/**
 * M5 LIVE smoke driver (DESIGN.md Part L / plan Task 4).
 *
 * Runs the WeCom + DingTalk {@link BridgeRuntime}s IN-PROCESS against the real
 * production Synapse at 127.0.0.1:8008:
 *   - a FAKE platform transport (inbound injection + outbound capture), and
 *   - the REAL bot-sdk live `AppserviceMatrixClient` (AS `?user_id=` masquerade), and
 *   - the REAL `AppserviceRunner` HTTP server bound to :9002 / :9003, so live
 *     Synapse PUTs appservice transactions into it.
 * The Rust WeChat bridge runs as a detached binary on :9001 (started by
 * m5-smoke.sh) and is exercised purely over HTTP (health + txn + bad-token).
 *
 * Personal WeChat stays gated OFF; WeChat inbound/outbound is not driven live.
 * Executed via Node 24 native TS type-stripping (loosely typed, never compiled).
 */
// @ts-nocheck -- harness runs under Node type-stripping; not part of any package build.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Synapse } from "./lib/synapse.ts";
import { makeWecomFake, makeDingtalkFake, makeDingtalkFetch, PNG_BYTES } from "./lib/fakes.ts";

import {
  MemoryMappingStore,
  AppserviceMatrixClient,
  createAppserviceIntentFactory,
  namespacesAreDisjoint,
  aliasNamespacesAreDisjoint,
  controlRoomAlias,
  controlRoomAliasLocalpart,
  buildControlRoomCreationRequest,
  loadRegistration,
  asBotMxid,
} from "../../packages/core/dist/index.js";
import { createWecomRuntime, wecomPortalConfig } from "../../packages/wecom/dist/main.js";
import {
  createWecomAdapter,
  DEFAULT_WECOM_BRIDGE_CONFIG,
  ADAPTER as WECOM_ADAPTER,
} from "../../packages/wecom/dist/index.js";
import { createDingtalkRuntime, dingtalkPortalConfig } from "../../packages/dingtalk/dist/main.js";
import {
  createDingtalkAdapter,
  DEFAULT_DINGTALK_BRIDGE_CONFIG,
  ADAPTER as DINGTALK_ADAPTER,
} from "../../packages/dingtalk/dist/index.js";

/// ---------------------------------------------------------------------------
//> Constants + tiny test framework.
/// ---------------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const HS_URL = process.env.M5_HS_URL ?? "http://127.0.0.1:8008";
const HOMESERVER = process.env.M5_SERVER_NAME ?? "localhost";
const REG_DIR = resolve(REPO, "deploy/synapse");
const STATE_DIR = resolve(HERE, "state");
const WECHAT_PORT = 9001;
const WECOM_PORT = WECOM_ADAPTER.port; // 9002
const DINGTALK_PORT = DINGTALK_ADAPTER.port; // 9003

const SILENT_LOG = {
  debug() {}, info() {}, warn() {}, error() {},
  child() { return SILENT_LOG; },
};

let passed = 0;
let failed = 0;
let skipped = 0;
const failures: string[] = [];

function log(line: string): void {
  process.stdout.write(line + "\n");
}
function section(title: string): void {
  log(`\n== ${title} ==`);
}
function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    passed += 1;
    log(`  PASS  ${name}`);
  } else {
    failed += 1;
    failures.push(detail ? `${name} — ${detail}` : name);
    log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
function skip(name: string, why: string): void {
  skipped += 1;
  log(`  SKIP  ${name} (${why})`);
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Find a state event in a Synapse `/state` array. */
function stateEvent(state: any[], type: string, skey = ""): any {
  return state.find((e) => e.type === type && (e.state_key ?? "") === skey);
}

function readAdminToken(): string | null {
  if (process.env.SYNAPSE_ADMIN_TOKEN) return process.env.SYNAPSE_ADMIN_TOKEN.trim();
  const f = resolve(HERE, ".admin-token");
  if (existsSync(f)) return readFileSync(f, "utf8").trim();
  return null;
}

/// ---------------------------------------------------------------------------
//> Live runtime construction.
/// ---------------------------------------------------------------------------

async function buildLiveClient(platform: string, asToken: string): Promise<any> {
  const botUserId = asBotMxid(platform, HOMESERVER);
  const intents = await createAppserviceIntentFactory({
    homeserverUrl: HS_URL,
    asToken,
    botUserId,
  });
  // Provision the AS bot (sender_localpart) so Synapse accepts its room creates.
  await intents(botUserId).ensureRegistered();
  return { botUserId, client: new AppserviceMatrixClient({ homeserver: HOMESERVER, botUserId, intents }) };
}

/// ---------------------------------------------------------------------------
//> Main.
/// ---------------------------------------------------------------------------

const created = { rooms: [] as string[], ghosts: [] as string[], users: [] as string[] };

async function main(): Promise<void> {
  const adminToken = readAdminToken();
  const syn = new Synapse(HS_URL, adminToken);

  section("Preflight");
  const ver = await syn.versions();
  check("Synapse :8008 reachable", ver.status === 200, `status=${ver.status}`);
  if (ver.status !== 200) {
    log("\nSynapse unreachable — aborting.");
    finish();
    return;
  }
  log(`  Synapse versions: ${JSON.stringify(ver.body.versions?.slice(-3) ?? ver.body)}`);
  if (!adminToken) log("  NOTE: no admin token — outbound/MXC-download/teardown-cleanup will be SKIPPED.");

  // Load the three registrations (generated by m5-setup.sh).
  const wecomReg = loadRegistration(resolve(REG_DIR, "registration-wecom.yaml"));
  const dingtalkReg = loadRegistration(resolve(REG_DIR, "registration-dingtalk.yaml"));
  const wechatReg = loadRegistration(resolve(REG_DIR, "registration-wechat.yaml"));

  section("M.3 cross-bridge registration invariants");
  check("namespaces pairwise disjoint", namespacesAreDisjoint(["wechat_personal", "wecom", "dingtalk"]) === true);
  const ids = new Set([wecomReg.id, dingtalkReg.id, wechatReg.id]);
  check("distinct AS ids", ids.size === 3, `${[...ids].join(",")}`);
  const asTokens = new Set([wecomReg.asToken, dingtalkReg.asToken, wechatReg.asToken]);
  const hsTokens = new Set([wecomReg.hsToken, dingtalkReg.hsToken, wechatReg.hsToken]);
  check("AS-token isolation (distinct as_tokens)", asTokens.size === 3);
  check("AS-token isolation (distinct hs_tokens)", hsTokens.size === 3);
  check("per-bridge urls distinct", new Set([wecomReg.url, dingtalkReg.url, wechatReg.url]).size === 3,
    `${wecomReg.url} ${dingtalkReg.url} ${wechatReg.url}`);
  check("wecom ghost namespace @wc_", /@wc_/.test(readFileSync(resolve(REG_DIR, "registration-wecom.yaml"), "utf8")));
  check("dingtalk ghost namespace @dt_", /@dt_/.test(readFileSync(resolve(REG_DIR, "registration-dingtalk.yaml"), "utf8")));
  check("wechat ghost namespace @wx_", /@wx_/.test(readFileSync(resolve(REG_DIR, "registration-wechat.yaml"), "utf8")));

  // --- Build the two live TS runtimes. -------------------------------------
  section("Boot live WeCom + DingTalk runtimes (real Synapse client, fake transport)");
  const wecomBot = asBotMxid("wecom", HOMESERVER);
  const dingtalkBot = asBotMxid("dingtalk", HOMESERVER);

  const wecomTransport = makeWecomFake();
  const wecomStore = new MemoryMappingStore();
  const wecomLive = await buildLiveClient("wecom", wecomReg.asToken);
  const wecomAdapter = createWecomAdapter(
    { ...DEFAULT_WECOM_BRIDGE_CONFIG, mode: "ws", botId: "bot-1", secret: "sec-1" },
    { now: () => Date.now(), log: SILENT_LOG as never, transportFactory: () => wecomTransport as never },
  );
  const wecomRuntime = createWecomRuntime({
    adapter: wecomAdapter, client: wecomLive.client, store: wecomStore,
    registration: { hsToken: wecomReg.hsToken }, homeserver: HOMESERVER,
    portalConfig: wecomPortalConfig(HOMESERVER), log: (m: string) => log(`  [wecom] ${m}`),
  });
  const wecomPort = await wecomRuntime.start(WECOM_PORT);
  check("wecom appservice listening on :9002", wecomPort === WECOM_PORT, `port=${wecomPort}`);

  // Diagnostic tap (M5_TAP=1): log every transaction the runner actually receives,
  // so we can see whether Synapse pushes the live tester event to :9002 at all.
  if (process.env.M5_TAP === "1") {
    const origProcess = wecomRuntime.runner.process.bind(wecomRuntime.runner);
    wecomRuntime.runner.process = (txnId: string, tok: string, txn: any) => {
      const evs = (txn?.events ?? []).map((e: any) => ({ t: e.type, s: e.sender, r: e.roomId }));
      const tokOk = tok === wecomReg.hsToken;
      log(`  [tap] wecom runner.process txn=${txnId} n=${evs.length} tokOk=${tokOk} gotLen=${tok?.length} got=${String(tok).slice(0, 12)} want=${wecomReg.hsToken.slice(0, 12)} ${JSON.stringify(evs)}`);
      const rep = origProcess(txnId, tok, txn);
      log(`  [tap]   -> ${JSON.stringify(rep)}`);
      return rep;
    };
  }

  const dingtalkTransport = makeDingtalkFake();
  const dingtalkFetch = makeDingtalkFetch();
  const dingtalkStore = new MemoryMappingStore();
  const dingtalkLive = await buildLiveClient("dingtalk", dingtalkReg.asToken);
  const dtTokens = { getAccessToken: async () => "tok-adapter", clear() {}, isCached: () => false };
  const dingtalkAdapter = createDingtalkAdapter(
    { ...DEFAULT_DINGTALK_BRIDGE_CONFIG, clientId: "robot-app", clientSecret: "secret" },
    { log: SILENT_LOG as never, tokens: dtTokens as never, now: () => Date.now(),
      fetchFn: dingtalkFetch.fn as never, transportFactory: () => dingtalkTransport as never },
  );
  const dingtalkRuntime = createDingtalkRuntime({
    adapter: dingtalkAdapter, client: dingtalkLive.client, store: dingtalkStore,
    registration: { hsToken: dingtalkReg.hsToken }, homeserver: HOMESERVER,
    portalConfig: dingtalkPortalConfig(HOMESERVER), log: (m: string) => log(`  [dingtalk] ${m}`),
  });
  const dingtalkPort = await dingtalkRuntime.start(DINGTALK_PORT);
  check("dingtalk appservice listening on :9003", dingtalkPort === DINGTALK_PORT, `port=${dingtalkPort}`);

  // --- WeCom inbound: portal + ghost + text (LIVE Synapse). ----------------
  section("WeCom inbound → live portal (E.2) + ghost + m.text");
  const wcConv = "u1";
  const wcGhost = `@wc_${wcConv}:${HOMESERVER}`;
  wecomTransport.pushMessage({
    cmd: "aibot_msg_callback", headers: { req_id: "req-1" },
    body: { msgid: "m1", chattype: "single", from: { userid: wcConv, name: "Alice" },
      msgtype: "text", text: { content: "hello bridge" }, create_time: Date.now() },
  });
  await sleep(300);
  await wecomRuntime.tick();

  const wcPortal = wecomStore.getPortalByRemote("wecom", wcConv);
  const wcRoom = wcPortal?.matrixRoomId;
  check("portal bijection committed (store)", typeof wcRoom === "string" && wcRoom.startsWith("!"), `room=${wcRoom}`);
  check("ghost bijection committed (store)", wecomStore.getGhost("wecom", wcConv)?.matrixUserId === wcGhost);
  if (wcRoom) created.rooms.push(wcRoom);
  created.ghosts.push(wcGhost);

  if (wcRoom) {
    const st = await syn.roomState(wecomReg.asToken, wecomBot, wcRoom);
    const state: any[] = Array.isArray(st.body) ? st.body : [];
    check("room state readable via AS token", st.status === 200 && state.length > 0, `status=${st.status}`);

    const pl = stateEvent(state, "m.room.power_levels")?.content ?? {};
    check("E.2 power_levels: AS bot = 100", pl.users?.[wecomBot] === 100, JSON.stringify(pl.users));
    check("E.2 power_levels: ban/kick/invite/redact = 50",
      pl.ban === 50 && pl.kick === 50 && pl.invite === 50 && pl.redact === 50);
    check("E.2 power_levels: events_default 0 / state_default 50 / users_default 0",
      pl.events_default === 0 && pl.state_default === 50 && pl.users_default === 0);
    check("E.2 history_visibility = shared",
      stateEvent(state, "m.room.history_visibility")?.content?.history_visibility === "shared");
    check("E.2 join_rules = invite",
      stateEvent(state, "m.room.join_rules")?.content?.join_rule === "invite");
    check("E.2 guest_access = forbidden",
      stateEvent(state, "m.room.guest_access")?.content?.guest_access === "forbidden");
    const portalEv = stateEvent(state, "im.matrix_china.portal")?.content;
    check("im.matrix_china.portal state present", !!portalEv, JSON.stringify(portalEv));
    check("portal state: platform wecom / conv id / is_group false",
      portalEv?.platform === "wecom" && portalEv?.remote_conversation_id === wcConv && portalEv?.is_group === false);
    check("E.2 room name = 'WeCom · Alice'",
      stateEvent(state, "m.room.name")?.content?.name === "WeCom · Alice",
      JSON.stringify(stateEvent(state, "m.room.name")?.content));
    check("E.2 room topic = 'wecom · u1'",
      stateEvent(state, "m.room.topic")?.content?.topic === `wecom · ${wcConv}`);

    const jm = await syn.joinedMembers(wecomReg.asToken, wecomBot, wcRoom);
    const joined = jm.body?.joined ?? {};
    check("AS bot joined portal", !!joined[wecomBot]);
    check("ghost joined portal (auto-join fix)", !!joined[wcGhost], `members=${Object.keys(joined).join(",")}`);

    const prof = await syn.profileDisplayName(wcGhost);
    check("ghost display_name provisioned = Alice", prof.body?.displayname === "Alice", JSON.stringify(prof.body));

    const msgs = await syn.roomMessages(wecomReg.asToken, wecomBot, wcRoom);
    const chunk: any[] = msgs.body?.chunk ?? [];
    const textEv = chunk.find((e) => e.type === "m.room.message" && e.sender === wcGhost && e.content?.msgtype === "m.text");
    check("ghost emitted m.text 'hello bridge' into live room",
      textEv?.content?.body === "hello bridge", JSON.stringify(textEv?.content));
  }

  // --- WeCom inbound media: live upload → mxc → m.image. --------------------
  section("WeCom inbound media → live MXC upload → m.image");
  if (wcRoom) {
    await wecomRuntime.inbound.handle({
      platform: "wecom", remoteConversationId: wcConv, conversationName: "Alice", isGroup: false,
      remoteSenderId: wcConv, senderName: "Alice", remoteMessageId: "media-1", timestamp: Date.now(),
      media: [{ mimeType: "image/png", filename: "x.png", data: PNG_BYTES }],
    } as never);
    await wecomRuntime.settle();
    const msgs = await syn.roomMessages(wecomReg.asToken, wecomBot, wcRoom);
    const chunk: any[] = msgs.body?.chunk ?? [];
    const imgEv = chunk.find((e) => e.type === "m.room.message" && e.sender === wcGhost && e.content?.msgtype === "m.image");
    check("media uploaded to a real mxc:// URI", typeof imgEv?.content?.url === "string" && imgEv.content.url.startsWith("mxc://"),
      JSON.stringify(imgEv?.content));
  } else skip("inbound media upload", "no portal room");

  // --- Loop / echo guard (deterministic + live corroboration). -------------
  section("Outbound filter + loop/echo guard");
  if (wcRoom) {
    const guardGhost = wecomRuntime.runner.process("guard-ghost", wecomReg.hsToken, {
      events: [{ eventId: "$g1", type: "m.room.message", roomId: wcRoom, sender: wcGhost, content: { msgtype: "m.text", body: "echo" } }],
    });
    check("loop guard skips own ghost sender", guardGhost.admitted === 0 && guardGhost.skipped === 1, JSON.stringify(guardGhost));
    const guardBot = wecomRuntime.runner.process("guard-bot", wecomReg.hsToken, {
      events: [{ eventId: "$g2", type: "m.room.message", roomId: wcRoom, sender: wecomBot, content: { msgtype: "m.text", body: "echo" } }],
    });
    check("loop guard skips AS-bot sender", guardBot.admitted === 0 && guardBot.skipped === 1, JSON.stringify(guardBot));
    const guardUnbridged = wecomRuntime.runner.process("guard-unbridged", wecomReg.hsToken, {
      events: [{ eventId: "$g3", type: "m.room.message", roomId: "!notaportal:localhost", sender: "@human:localhost", content: { msgtype: "m.text", body: "x" } }],
    });
    check("unbridged room dropped (never forwarded)", guardUnbridged.admitted === 0 && guardUnbridged.skipped === 1);
    // Live corroboration: Synapse pushed the ghost's own "hello bridge" back; it must NOT reach the transport.
    for (let i = 0; i < 6; i++) { await wecomRuntime.tick(); await sleep(250); }
    const echoed = wecomTransport.sent.find((s) => JSON.stringify(s.body).includes("hello bridge"));
    check("live: ghost's own inbound event NOT re-forwarded to remote", !echoed);
  }

  // --- Transaction receiver: HTTP surface + replay dedup + isolation. ------
  section("Transactions arrive (HTTP) + txnId replay dedup + per-bridge routing");
  check("bad hs_token → 403", (await syn.putTransaction(WECOM_PORT, "wrong-token", "txn-bad", [])) === 403);
  check("good hs_token heartbeat → 200", (await syn.putTransaction(WECOM_PORT, wecomReg.hsToken, "txn-hb", [])) === 200);
  if (wcRoom) {
    const ev = { eventId: "$r1", type: "m.room.message", roomId: wcRoom, sender: "@operator:localhost", content: { msgtype: "m.text", body: "replay" } };
    const r1 = wecomRuntime.runner.process("txn-replay", wecomReg.hsToken, { events: [ev] });
    const r2 = wecomRuntime.runner.process("txn-replay", wecomReg.hsToken, { events: [ev] });
    check("first txn admitted", r1.admitted === 1, JSON.stringify(r1));
    check("replayed txnId ignored (duplicate_txn)", r2.rejected === "duplicate_txn" && r2.admitted === 0, JSON.stringify(r2));
  }
  check("wecom runner rejects dingtalk hs_token (token isolation)",
    (await syn.putTransaction(WECOM_PORT, dingtalkReg.hsToken, "txn-iso-1", [])) === 403);
  check("dingtalk runner rejects wecom hs_token (token isolation)",
    (await syn.putTransaction(DINGTALK_PORT, wecomReg.hsToken, "txn-iso-2", [])) === 403);

  // --- DingTalk inbound: live portal + ghost (proves 2nd AS E.2). ----------
  section("DingTalk inbound → live portal + ghost");
  dingtalkTransport.push({
    messageId: "stream-1",
    data: JSON.stringify({ conversationType: "1", conversationId: "conv-dm-1", senderStaffId: "staff-1",
      senderNick: "Bob", msgtype: "text", text: { content: "hello dingtalk" }, msgId: "dt-m1" }),
  });
  await sleep(300);
  await dingtalkRuntime.tick();
  const dtPortal = dingtalkStore.getPortalByRemote("dingtalk", "conv-dm-1");
  const dtRoom = dtPortal?.matrixRoomId;
  const dtGhost = `@dt_staff-1:${HOMESERVER}`;
  check("dingtalk portal created (live)", typeof dtRoom === "string" && dtRoom.startsWith("!"), `room=${dtRoom}`);
  check("dingtalk ghost committed (store)", dingtalkStore.getGhost("dingtalk", "staff-1")?.matrixUserId === dtGhost);
  if (dtRoom) created.rooms.push(dtRoom);
  created.ghosts.push(dtGhost);
  if (dtRoom) {
    const st = await syn.roomState(dingtalkReg.asToken, dingtalkBot, dtRoom);
    const state: any[] = Array.isArray(st.body) ? st.body : [];
    const pl = stateEvent(state, "m.room.power_levels")?.content ?? {};
    check("dingtalk E.2: AS bot = 100", pl.users?.[dingtalkBot] === 100);
    check("dingtalk portal state platform = dingtalk (platformLabel, lowercase)",
      stateEvent(state, "im.matrix_china.portal")?.content?.platform === "dingtalk");
    const jm = await syn.joinedMembers(dingtalkReg.asToken, dingtalkBot, dtRoom);
    check("dingtalk ghost joined portal", !!(jm.body?.joined ?? {})[dtGhost]);
  }

  // --- Platform-scoped dedup: same remoteMessageId, both platforms admit. --
  section("Platform-scoped dedup (same remote message id, different platforms)");
  wecomTransport.pushMessage({
    cmd: "aibot_msg_callback", headers: { req_id: "req-dup" },
    body: { msgid: "dup-1", chattype: "single", from: { userid: "u2", name: "Carol" },
      msgtype: "text", text: { content: "dup wecom" }, create_time: Date.now() },
  });
  dingtalkTransport.push({
    messageId: "stream-dup",
    data: JSON.stringify({ conversationType: "1", conversationId: "conv-dm-2", senderStaffId: "staff-2",
      senderNick: "Dave", msgtype: "text", text: { content: "dup dingtalk" }, msgId: "dup-1" }),
  });
  await sleep(300);
  await wecomRuntime.tick();
  await dingtalkRuntime.tick();
  const dupWc = wecomStore.getGhost("wecom", "u2");
  const dupDt = dingtalkStore.getGhost("dingtalk", "staff-2");
  check("wecom processed remoteMessageId 'dup-1'", !!dupWc);
  check("dingtalk processed the SAME 'dup-1' (platform-scoped, not cross-suppressed)", !!dupDt);
  const dupWcRoom = wecomStore.getPortalByRemote("wecom", "u2")?.matrixRoomId;
  const dupDtRoom = dingtalkStore.getPortalByRemote("dingtalk", "conv-dm-2")?.matrixRoomId;
  if (dupWcRoom) created.rooms.push(dupWcRoom);
  if (dupDtRoom) created.rooms.push(dupDtRoom);
  if (dupWc) created.ghosts.push(`@wc_u2:${HOMESERVER}`);
  if (dupDt) created.ghosts.push(`@dt_staff-2:${HOMESERVER}`);

  // --- Outbound Matrix→remote + MXC download (needs admin token). ---------
  section("Outbound: real Matrix message → filter → remote (via live Synapse txn)");
  if (adminToken && wcRoom) {
    const tester = `@m5_tester:${HOMESERVER}`;
    const cu = await syn.adminCreateUser(tester, "m5-passw0rd");
    check("admin created @m5_tester", cu.status === 200 || cu.status === 201, `status=${cu.status}`);
    created.users.push(tester);
    const lg = await syn.adminLogin(tester);
    const testerToken = lg.body?.access_token;
    check("admin minted tester access token", typeof testerToken === "string" && testerToken.length > 0);
    // This Synapse's admin force-join requires the admin to already be in the room
    // (chicken-and-egg on a fresh portal), so the AS bot (PL 100, already joined)
    // invites the tester, which then accepts with its own token.
    const wcBotMxid = asBotMxid("wecom", HOMESERVER);
    const inv = await syn.inviteAsBot(wecomReg.asToken, wcBotMxid, wcRoom, tester);
    check("AS bot invited tester into portal", inv.status === 200, `status=${inv.status} ${JSON.stringify(inv.body)}`);
    const jj = testerToken ? await syn.joinRoomAs(testerToken, wcRoom) : { status: 0, body: {} };
    check("tester accepted invite (joined portal)", jj.status === 200, `status=${jj.status} ${JSON.stringify(jj.body)}`);

    if (testerToken) {
      await syn.sendEventAs(testerToken, wcRoom, "m.room.message", { msgtype: "m.text", body: "from matrix" }, "m5-out-1");
      let cap: any = null;
      for (let i = 0; i < 40 && !cap; i++) {
        await wecomRuntime.tick();
        await sleep(300);
        cap = wecomTransport.sent.find((s) => JSON.stringify(s.body).includes("from matrix"));
      }
      check("Matrix→remote text delivered (Synapse txn → runner → dispatcher → transport)", !!cap,
        `sent=${JSON.stringify(wecomTransport.sent)}`);

      // Outbound MXC download: tester uploads real media, sends m.image; bridge downloads + re-uploads to remote.
      const up = await syn.uploadMediaAs(testerToken, PNG_BYTES, "image/png");
      if (up.mxc) {
        const uploadsBefore = wecomTransport.uploads.length;
        await syn.sendEventAs(testerToken, wcRoom, "m.room.message",
          { msgtype: "m.image", body: "pic.png", url: up.mxc, info: { mimetype: "image/png" } }, "m5-out-2");
        let got = false;
        for (let i = 0; i < 40 && !got; i++) {
          await wecomRuntime.tick();
          await sleep(300);
          got = wecomTransport.uploads.length > uploadsBefore;
        }
        check("outbound MXC download → remote media upload", got, `uploads=${wecomTransport.uploads.length}`);
      } else skip("outbound MXC download", `tester media upload failed (${up.status})`);
    }
  } else skip("outbound Matrix→remote + MXC download", adminToken ? "no portal room" : "no admin token");

  // --- Retries / backoff / circuit-breaker (dedicated fail-mode runtime). --
  section("Retries / backoff / circuit-breaker (injected transient failure)");
  await retryBreakerBattery();

  // --- WeChat (Rust) bridge over HTTP on :9001. ---------------------------
  section("WeChat (Rust) bridge :9001 — transactions + health + token isolation");
  const wxHealth = await syn.bridgeHealth(WECHAT_PORT);
  // With the personal-WeChat gate OFF the adapter is intentionally NOT connected,
  // so /health honestly reports `stalled` → 503 (see main.rs health()). The bridge
  // is up and serving; 503 is the correct gated-off posture, NOT a failure.
  check("wechat /health → 503 (gated-off honest posture, bridge up)", wxHealth === 503, `status=${wxHealth}`);
  check("wechat txn (good hs_token) → 200", (await syn.putTransaction(WECHAT_PORT, wechatReg.hsToken, "wx-txn", [])) === 200);
  check("wechat txn replay → 200 (idempotent)", (await syn.putTransaction(WECHAT_PORT, wechatReg.hsToken, "wx-txn", [])) === 200);
  check("wechat bad hs_token → 403", (await syn.putTransaction(WECHAT_PORT, "nope", "wx-bad", [])) === 403);
  check("wechat rejects wecom hs_token (per-bridge routing)", (await syn.putTransaction(WECHAT_PORT, wecomReg.hsToken, "wx-iso", [])) === 403);

  // --- M6: operator control & observability (I.1 / I.6 / I.11). ------------
  section("M6 operator control — control-room alias + provisioning + /health + /metrics");

  // (1) Each generated registration reserves the control-room ALIAS namespace:
  //     a users-only namespace would NOT deliver an operator's `!status` command
  //     to the bridge (Synapse routes by the room's canonical alias).
  const regText = (f: string) => readFileSync(resolve(REG_DIR, `registration-${f}.yaml`), "utf8");
  check("wechat registration reserves control-room alias namespace",
    /aliases:[\s\S]*#matrix-china-wechat-control/.test(regText("wechat")));
  check("wecom registration reserves control-room alias namespace",
    /aliases:[\s\S]*#matrix-china-wecom-control/.test(regText("wecom")));
  check("dingtalk registration reserves control-room alias namespace",
    /aliases:[\s\S]*#matrix-china-dingtalk-control/.test(regText("dingtalk")));
  check("control-room alias namespaces pairwise disjoint",
    aliasNamespacesAreDisjoint(["wechat_personal", "wecom", "dingtalk"]) === true);

  // (2) Provision a REAL control room through the I.11 builder (live Synapse):
  //     canonical alias reserved, AS bot PL 100, admins raised to >= minPlWrite,
  //     invite-only + no guests.
  const admins: string[] = [];
  if (adminToken) {
    const op = `@m6_op:${HOMESERVER}`;
    const cu = await syn.adminCreateUser(op, "m6-passw0rd");
    if (cu.status === 200 || cu.status === 201) { admins.push(op); created.users.push(op); }
  }
  const crReq = buildControlRoomCreationRequest(
    { aliasLocalpart: controlRoomAliasLocalpart("wecom"), admins, minPlWrite: 50 },
    wecomPortalConfig(HOMESERVER),
  );
  check("control-room request reserves the canonical alias localpart",
    crReq.room_alias_name === "matrix-china-wecom-control", String(crReq.room_alias_name));
  let crRoom: string | null = null;
  try {
    crRoom = await wecomLive.client.createRoom(crReq);
    if (crRoom) created.rooms.push(crRoom);
  } catch (e) {
    log(`  control-room createRoom failed: ${String(e)}`);
  }
  check("control room created live", typeof crRoom === "string" && crRoom.startsWith("!"), `room=${crRoom}`);

  if (crRoom) {
    const alias = controlRoomAlias("wecom", HOMESERVER);
    const dir = await syn.directoryRoom(alias);
    check("canonical control-room alias resolves to the created room",
      dir.status === 200 && dir.body?.room_id === crRoom, `${dir.status} ${JSON.stringify(dir.body)}`);

    const st = await syn.roomState(wecomReg.asToken, wecomBot, crRoom);
    const state: any[] = Array.isArray(st.body) ? st.body : [];
    const pl = stateEvent(state, "m.room.power_levels")?.content ?? {};
    check("control-room PL: AS bot = 100", pl.users?.[wecomBot] === 100, JSON.stringify(pl.users));
    if (admins.length > 0) {
      check("control-room PL: admin raised to >= minPlWrite (50)",
        (pl.users?.[admins[0]] ?? 0) >= 50, JSON.stringify(pl.users));
    } else skip("control-room admin PL", "no admin token");
    check("control-room join_rules = invite",
      stateEvent(state, "m.room.join_rules")?.content?.join_rule === "invite");
    check("control-room guest_access = forbidden",
      stateEvent(state, "m.room.guest_access")?.content?.guest_access === "forbidden");
    check("control-room name = 'WeCom Control Room'",
      stateEvent(state, "m.room.name")?.content?.name === "WeCom Control Room",
      JSON.stringify(stateEvent(state, "m.room.name")?.content));
  } else skip("control-room alias resolve + PL assertions", "createRoom failed");

  // (3) The Rust wechat bridge serves I.6 Tier-2 GET /metrics on the SAME
  //     loopback listener (Prometheus defaults ON), scoped to platform="wechat".
  const mx = await syn.bridgeMetrics(WECHAT_PORT);
  check("wechat GET /metrics → 200 (Prometheus enabled by default)", mx.status === 200, `status=${mx.status}`);
  check("wechat /metrics content-type is Prometheus text", /text\/plain/.test(mx.contentType), mx.contentType);
  check("wechat /metrics exposes matrix_china_ series with platform=\"wechat\"",
    /matrix_china_/.test(mx.text) && /platform="wechat"/.test(mx.text), mx.text.slice(0, 160));

  // --- Independent restart: stopping wecom must not affect dingtalk. ------
  section("Independent restart / lifecycle isolation");
  await wecomRuntime.stop();
  const dtAfter = await syn.putTransaction(DINGTALK_PORT, dingtalkReg.hsToken, "txn-after-wecom-stop", []);
  check("dingtalk still serving after wecom stopped", dtAfter === 200, `status=${dtAfter}`);
  let wecomDown = false;
  try {
    const s = await syn.putTransaction(WECOM_PORT, wecomReg.hsToken, "txn-after-stop", []);
    wecomDown = s !== 200;
  } catch { wecomDown = true; }
  check("wecom port closed after stop", wecomDown);

  await dingtalkRuntime.stop();
  wecomStore.close();
  dingtalkStore.close();
  finish();
}

/// ---------------------------------------------------------------------------
//> Retry / backoff / circuit-breaker battery (deterministic clock + rng).
/// ---------------------------------------------------------------------------

async function retryBreakerBattery(): Promise<void> {
  let clock = 0;
  const rng = () => 0; // backoff factor = 0.5 → deterministic delays (250,500,1000,2000,...)
  const transport = makeWecomFake();
  transport.sendResponse = { errcode: -1, errmsg: "transient" }; // retriable failure
  const store = new MemoryMappingStore();
  const live = await buildLiveClient("wecom", loadRegistration(resolve(REG_DIR, "registration-wecom.yaml")).asToken);
  const adapter = createWecomAdapter(
    { ...DEFAULT_WECOM_BRIDGE_CONFIG, mode: "ws", botId: "bot-1", secret: "sec-1" },
    { now: () => clock, log: SILENT_LOG as never, transportFactory: () => transport as never },
  );
  const runtime = createWecomRuntime({
    adapter, client: live.client, store,
    registration: { hsToken: "unused" }, homeserver: HOMESERVER,
    portalConfig: wecomPortalConfig(HOMESERVER), now: () => clock, rng,
  });
  await runtime.start(0); // ephemeral port; not Synapse-facing

  const conv = "retry-conv";
  const payload = { platform: "wecom", remoteConversationId: conv, senderDisplayName: "Op", text: "retry me" };
  // A failed drain pushes the row's nextAttemptAt into the FUTURE, so inspect the
  // row's attempts with a far-future "now" (outboxDue filters nextAttemptAt<=now).
  const FAR = Number.MAX_SAFE_INTEGER;

  // Drain #1..#5: each fails and backs off. The clock steps track the CUMULATIVE
  // backoff schedule (rng()=>0 → factor 0.5 → delays 250,500,1000,2000), so the row
  // is due at 0,250,750,1750,3750. The 5th attempt reaches maxAttempts → row removed
  // AND the 5th consecutive failure opens the per-conversation breaker.
  const attemptsSeen: number[] = [];
  const steps = [0, 250, 750, 1750, 3750];
  runtime.dispatcher.enqueue("wecom", conv, payload);
  for (let i = 0; i < 5; i++) {
    clock = steps[i]!;
    await runtime.dispatcher.drain();
    const rows = store.outboxDue(FAR, 10);
    attemptsSeen.push(rows.length > 0 ? rows[0]!.attempts : -1);
  }
  check("retriable failure re-attempted with incrementing attempts",
    attemptsSeen[0] === 1 && attemptsSeen[1] === 2 && attemptsSeen[2] === 3 && attemptsSeen[3] === 4,
    JSON.stringify(attemptsSeen));
  check("row dropped after maxAttempts (5) + breaker opened",
    attemptsSeen[4] === -1 && store.outboxDue(FAR, 10).length === 0);

  // Breaker OPEN: a new row on the same conversation is skipped while open.
  const openedAt = clock; // 3750
  runtime.dispatcher.enqueue("wecom", conv, payload);
  await runtime.dispatcher.drain(); // clock == openedAt → breaker open → row untouched
  const blocked = store.outboxDue(FAR, 10);
  check("circuit breaker OPEN blocks send (row untouched)", blocked.length === 1 && blocked[0]!.attempts === 0,
    JSON.stringify(blocked.map((r) => r.attempts)));

  // After the cooldown the breaker goes half-open and the row is retried. The
  // transport still fails, so attempts→1 and the breaker RE-OPENS at this instant.
  clock = openedAt + 30_000; // 33750
  await runtime.dispatcher.drain();
  const halfOpen = store.outboxDue(FAR, 10);
  check("circuit breaker half-open after cooldown retries",
    halfOpen.length === 1 && halfOpen[0]!.attempts === 1, JSON.stringify(halfOpen.map((r) => r.attempts)));

  // Flip the transport to success and wait out the SECOND cooldown (the half-open
  // failure re-opened the breaker at 33750 and rescheduled the row to 34000). At
  // 63750 the row is due AND the breaker is half-open → success clears the row and
  // closes the breaker.
  transport.sendResponse = { errcode: 0, errmsg: "ok" };
  clock = clock + 30_000; // 63750
  await runtime.dispatcher.drain();
  check("successful send clears the outbox row + closes breaker", store.outboxDue(FAR, 10).length === 0);

  await runtime.stop();
  store.close();
}

/// ---------------------------------------------------------------------------
//> Teardown state + summary.
/// ---------------------------------------------------------------------------

function finish(): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(resolve(STATE_DIR, "created.json"), JSON.stringify(created, null, 2));
  } catch (e) {
    log(`  (could not write created.json: ${String(e)})`);
  }
  log("\n========================================");
  log(`M5/M6 LIVE SMOKE: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  if (failed > 0) {
    log("Failures:");
    for (const f of failures) log(`  - ${f}`);
  }
  log("========================================");
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  log(`\nFATAL: ${err?.stack ?? String(err)}`);
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(resolve(STATE_DIR, "created.json"), JSON.stringify(created, null, 2));
  } catch { /* ignore */ }
  process.exit(2);
});
