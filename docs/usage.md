# Usage guide

How a **human operator** connects their **WeChat (personal)**, **WeCom**, and
**DingTalk** accounts to a Synapse homeserver through the three
**matrix-china-im** bridges, and how the resulting Matrix **portal rooms** work.

> **Audience:** an operator who has already installed the stack. If you have not,
> do [`installation.md`](installation.md) first (Prerequisites → PostgreSQL →
> optional Caddy → Synapse → Element Web → the three bridges → verify). Day-2
> operations (secrets, safe stop, backup/restore, metrics, log rotation) live in
> [`deployment-ops.md`](operation/deployment-ops.md). The security policy (vuln reporting,
> never-paste-secrets, personal-WeChat ToS/ban risk) is in
> [§9 — Security](#9-security).

---

## 1. The three bridges at a glance

Each platform is a **separate Matrix Application Service** with its **own bot**,
its **own ghost namespace**, its **own loopback port**, and its **own store**:

| Platform | Bridge | Port | AS bot MXID | Ghost prefix | Control-room alias |
|---|---|---|---|---|---|
| Personal WeChat | `matrix-china-wechat` (Rust) | `127.0.0.1:9001` | `@matrix-china-wechat:<domain>` | `@wx_*` | `#matrix-china-wechat-control:<domain>` |
| WeCom | `wecom-bridge` (TS) | `127.0.0.1:9002` | `@matrix-china-wecom:<domain>` | `@wc_*` | `#matrix-china-wecom-control:<domain>` |
| DingTalk | `dingtalk-bridge` (TS) | `127.0.0.1:9003` | `@matrix-china-dingtalk:<domain>` | `@dt_*` | `#matrix-china-dingtalk-control:<domain>` |

`<domain>` is your Synapse `server_name` (the `DOMAIN` value in each env file).

- **Ghost** — a virtual Matrix user that represents a remote IM participant,
  e.g. `@wc_alice:<domain>` for a WeCom user with remote id `alice`.
- **Portal room** — a Matrix room that mirrors **one remote conversation on one
  platform**. Its AS bot creates it idempotently the first time a message arrives
  for that conversation.
- **Control room** — a dedicated, invite-only room (owned by each AS bot) where an
  allowlisted operator issues `!`-commands. See [§6](#6-the-control-room).

---

## 2. How portal rooms actually work (read this first)

This is the single most important concept, and it answers the common question
*"can I have one room with a WeChat user, a WeCom user, a DingTalk user and the
bridge bot together?"*

**A portal room is 1:1 with a single remote conversation on a single platform.**
Each bridge only creates, owns, tracks, and relays inside **its own** portal rooms
(keyed in its own store by `(platform, remoteConversationId)`). Consequently:

- A WeCom 1:1 chat becomes **one** WeCom portal room (bot `@matrix-china-wecom`,
  ghost `@wc_*`).
- A DingTalk 1:1 chat becomes **one** DingTalk portal room (bot
  `@matrix-china-dingtalk`, ghost `@dt_*`).
- A personal-WeChat chat becomes **one** WeChat portal room (bot
  `@matrix-china-wechat`, ghost `@wx_*`).

There are therefore **three bots and three portal rooms**, not one shared room.
You **cannot** get a single functioning portal that contains a WeChat user, a
WeCom user and a DingTalk user at once: the three appservices are independent, and
none of them relays messages in a room it does not own. (You *can* manually create
a Matrix room and invite `@wx_*`, `@wc_*` and `@dt_*` ghosts plus all three bots —
but it will be an inert room: no bridge tracks it, so nothing is relayed to or from
any IM platform. Do not use this as a "combined portal".)

**What you get instead — and what is normally wanted:**

- **The operator (you) is in all three portal rooms**, so from Element Web you
  personally see and chat with your WeChat contact, your WeCom contact and your
  DingTalk contact — in three rooms, side by side in your room list.
- **A shared bot can be in all three rooms.** The DSH-Movie bot
  (`@dsh-movie-bot:<domain>`) is auto-invited into every portal and auto-accepts
  invites from a bridge AS bot (see
  [`dsh-movie-contract.md`](specs/dsh-movie-contract.md)). So a *single* logical
  participant can follow all three platforms — across three rooms, never merged
  into one.

If your goal is "one place where a bot consumes all three IM platforms", that place
is the **set of portal rooms** (unified at the Synapse/Matrix layer, per DESIGN
decision **D6** — DSH-Movie is Matrix-only and never branches on platform), not a
single merged room.

---

## 3. Before you begin

1. **Bridges are up and healthy.** On the Synapse host:
   ```bash
   for p in 9001 9002 9003; do printf "port %s -> " "$p"; \
     curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:$p/health; done
   ```
   `200` = ok. `503` = degraded/stalled — for WeCom/DingTalk this almost always
   means **missing or wrong platform credentials** (fill them in below). For
   WeChat, `503` with `matrix_china_connected{platform="wechat_personal"}=0` is the
   honest **gated** posture until you opt in ([§5](#5-connect-a-personal-wechat-account-experimental--qr-login)).
2. **Your operator MXID.** In Element Web: avatar → your profile → copy your Matrix
   ID, e.g. `@you:<domain>`. You will add it to `CONTROL_ROOM_ADMINS`.
3. **Env file locations** (`0600`, gitignored — never commit them):
   `deploy/env/wechat.env`, `deploy/env/wecom.env`, `deploy/env/dingtalk.env`.
   After editing any of them, restart that bridge:
   ```bash
   sudo systemctl restart wechat-bridge    # or wecom-bridge / dingtalk-bridge
   ```
4. **Never paste secrets.** Do not share `as_token`/`hs_token`, `registration.yaml`,
   any `*.env` contents, or a WeChat QR code. See [§9 — Security](#9-security).

---

## 4. Connect WeCom and DingTalk (official APIs)

WeCom and DingTalk use **official server-side APIs** — there is no per-user QR scan.
You register an app in the vendor console, put its credentials in the bridge env
file, and the bridge connects out to the platform. End users then message that app,
and a portal room is created for each conversation.

### 4.1 WeCom (企业微信)

1. **In the WeCom admin console**, create a **self-built app** (or smart bot) and
   collect: the **Corp ID**, the app's **Agent ID** and **Secret**, plus the
   callback **Token** and **EncodingAESKey**. The bridge talks to WeCom over the
   `@wecom/aibot-node-sdk` WebSocket + crypto path (outbound connection; no public
   webhook needed).
2. **Put them in `deploy/env/wecom.env`** (`0600`):
   ```dotenv
   DOMAIN=<domain>
   HOMESERVER_URL=http://127.0.0.1:8008
   WECOM_CORP_ID=wwxxxxxxxxxxxxxxxx
   WECOM_AGENT_ID=1000002
   WECOM_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxx
   WECOM_TOKEN=xxxxxxxxxxxxxxxx
   WECOM_AES_KEY=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
   CONTROL_ROOM_ADMINS=@you:<domain>
   ```
3. **Restart and verify:**
   ```bash
   sudo systemctl restart wecom-bridge
   curl -s http://127.0.0.1:9002/health        # expect 200 / connected
   ```
4. **Trigger the first portal.** From a WeCom account, send a message to the app /
   bot. Within seconds the WeCom AS bot creates a portal room
   (`#wc_<conversation>:<domain>`), provisions your ghost (`@wc_<you>:<domain>`),
   and mirrors the message into it. Accept the invite in Element Web and reply —
   your Matrix reply is relayed back to WeCom.

### 4.2 DingTalk (钉钉)

1. **In the DingTalk developer console**, create an app in **Stream mode** and
   collect the **App Key** (Client ID) and **App Secret** (Client Secret). Stream
   mode is outbound-connected, so **no public webhook / inbound port** is required.
2. **Put them in `deploy/env/dingtalk.env`** (`0600`):
   ```dotenv
   DOMAIN=<domain>
   HOMESERVER_URL=http://127.0.0.1:8008
   DINGTALK_APP_KEY=dingxxxxxxxxxxxxxxxx
   DINGTALK_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
   CONTROL_ROOM_ADMINS=@you:<domain>
   ```
3. **Restart and verify:**
   ```bash
   sudo systemctl restart dingtalk-bridge
   curl -s http://127.0.0.1:9003/health        # expect 200 / connected
   ```
4. **Trigger the first portal.** Message the DingTalk bot/app. The DingTalk AS bot
   creates the portal (`#dt_<conversation>:<domain>`) and your ghost
   (`@dt_<you>:<domain>`), and mirrors the conversation.

> **Note on `!<platform> login`.** The control-room `login` verb exists for all
> three platforms, but WeCom/DingTalk authenticate with the server-side
> credentials above — there is nothing to scan. `!wecom login` / `!dingtalk login`
> report the current connection posture rather than starting a QR flow. The QR
> login flow is specific to personal WeChat ([§5](#5-connect-a-personal-wechat-account-experimental--qr-login)).

---

## 5. Connect a personal-WeChat account (EXPERIMENTAL — QR login)

> **Ban risk.** Personal WeChat has **no official API**; the bridge uses an
> **unofficial** protocol. Live use may violate Tencent's ToS and can **permanently
> ban the account**. It is gated **off by default** and is not production-ready.
> Use a **dedicated disposable** account in a lab only. Full policy:
> [§9 — Security](#9-security) and
> [`deployment-ops.md` — Personal-WeChat opt-in](operation/deployment-ops.md#personal-wechat-opt-in-experimental).

1. **Opt in** in `deploy/env/wechat.env` (`0600`):
   ```dotenv
   DOMAIN=<domain>
   HOMESERVER_URL=http://127.0.0.1:8008
   ALLOW_PERSONAL_WECHAT=true     # gate ON (default false)
   WECHAT_MATRIX_LIVE=1           # required for a live, Synapse-backed client
   CONTROL_ROOM_ADMINS=@you:<domain>
   ```
2. **Restart and read the warning banner** (the bridge prints it on boot):
   ```bash
   sudo systemctl restart wechat-bridge
   journalctl -u wechat-bridge -n 40 --no-pager
   ```
   You must see `allow_personal_wechat = ON …`. With the gate **off** the banner
   reads `… = OFF (default): OFFLINE/synthetic only; NO live WeChat backend
   attached.` and `/health` reports the honest gated posture.
3. **Log in via QR.** In the WeChat **control room** ([§6](#6-the-control-room)) send:
   ```
   !wechat login
   ```
   The bridge posts a fresh QR (and writes a short-lived `qr-login.png` into its
   state dir). Scan it with the **disposable** WeChat account → confirm on the
   phone. `!wechat login` never serves a stale QR: it re-posts a still-valid
   unscanned one, else regenerates.
4. **Verify and trigger the first portal:**
   ```bash
   curl -s http://127.0.0.1:9001/health   # connected once logged in
   ```
   Have another WeChat user message the logged-in account. The WeChat AS bot
   creates the portal (`#wx_<conversation>:<domain>`) and the sender's ghost
   (`@wx_<them>:<domain>`). Group messages obey `WECHAT_REQUIRE_MENTION`
   (mention-gating).
5. **When done**, set `ALLOW_PERSONAL_WECHAT=false`, log out the disposable account,
   and restart the bridge to fully disable the platform.

---

## 6. The control room

Each AS bot owns an invite-only **control room** with the canonical alias
`#matrix-china-<label>-control:<domain>` (`<label>` = `wechat` | `wecom` |
`dingtalk`). Operator `!`-commands are honored **only** in the rooms listed in
`CONTROL_ROOM_IDS` and **only** from senders who clear **both** authz layers —
otherwise they are refused (fail-closed), logged, and counted.

**Two-layer authorization:**

1. **Power level** ≥ `CONTROL_ROOM_MIN_PL_WRITE` (default **50**).
2. **MXID allowlist** — the sender must be listed in `CONTROL_ROOM_ADMINS`.

**Setup (per bridge env file):**
```dotenv
CONTROL_ROOM_ADMINS=@you:<domain>
CONTROL_ROOM_IDS=!thecontrolroomid:<domain>   # optional if the bot creates the room
CONTROL_ROOM_MIN_PL_WRITE=50
```
Then join the control room in Element Web (accept the bot's invite). Commands are
always answered with an `m.notice` (never an actionable message), and secrets are
never echoed back.

**Command reference:**

| Command | Effect | Min PL |
|---|---|---|
| `!status` | Per-adapter posture: connected, lastEventAt, lastError, outbox depth, cursor lag, inflight jobs. | 50 |
| `!list-portals` | Enumerate the platform↔room mappings this bridge owns. | 50 |
| `!retry-failed` | Re-drive the per-conversation outbox (failed/backoff items). | 50 |
| `!<platform> login` | `!wechat login` → post a fresh QR. `!wecom`/`!dingtalk login` → report connection posture (no QR). | 50 |
| `!help` | List the available commands. | 50 |

`<platform>` ∈ `wechat`, `wecom`, `dingtalk`. Destructive commands
(`!deactivate-ghost`, `!reset-portal`, `!config set`) are a documented PL-100
extension point and are **not** built in this release.

---

## 7. Verify the end-to-end wiring

1. **All three bridges healthy:** the `/health` loop in [§3](#3-before-you-begin)
   returns `200` for each port once credentials are set (WeChat once logged in).
2. **Portals exist:** `!list-portals` in each control room lists the mirrored
   conversations; in Element Web you see the portal rooms with the correct ghosts
   (`@wc_*`, `@dt_*`, `@wx_*`) and the owning bot.
3. **Round-trip a message:** send text from the IM side → it appears in the portal;
   reply from Element Web → it is delivered back to the IM platform.
4. **Metrics (optional):** `curl -s http://127.0.0.1:900X/metrics` returns Prometheus
   text (loopback only) when `METRICS_PROMETHEUS_ENABLED=true`.
5. **Live checklists:** run the operator smoke tests in
   [`smoke/`](smoke/) for a full functional + operational pass per bridge.

---

## 8. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `/health` = `503` (WeCom/DingTalk) | Missing/wrong platform credentials | Fill `WECOM_*` / `DINGTALK_*` in the env file, restart the bridge ([§4](#4-connect-wecom-and-dingtalk-official-apis)). |
| `/health` = `503`, `wechat_personal=0` | Personal WeChat gated off (expected default) | Opt in with `ALLOW_PERSONAL_WECHAT=true` + `WECHAT_MATRIX_LIVE=1`, then `!wechat login` ([§5](#5-connect-a-personal-wechat-account-experimental--qr-login)). |
| Bridge exits immediately, no crash-loop | Invalid config value (`EX_CONFIG=78`) | Read `journalctl -u <bridge>`; the bridges fail closed on bad config — fix the value. |
| `!status` gets no reply in the room | Not a control room, or unauthorized sender | Set `CONTROL_ROOM_IDS`/`CONTROL_ROOM_ADMINS`; ensure your PL ≥ 50; ensure the room alias is in the bridge's reserved namespace. |
| No portal appears on inbound message | Credentials/registration mismatch, or Synapse not delivering | Re-check `AS_TOKEN`/`HS_TOKEN` against the `registration.yaml`, confirm the registrations are wired into `homeserver.yaml` `app_service_config_files`, restart Synapse. |
| A room with mixed `@wx_`/`@wc_`/`@dt_` ghosts relays nothing | Manually-created room is not a bridge portal | Expected — portals are per-platform and bridge-owned ([§2](#2-how-portal-rooms-actually-work-read-this-first)). Use the three real portal rooms. |

---

## 9. Security

### Reporting a vulnerability
Please report security vulnerabilities **privately** — do NOT open a public issue.
Use GitHub's private vulnerability reporting (if enabled) or the maintainer's
contact. We will acknowledge within 5 business days and coordinate disclosure.

### Never paste secrets
When reporting issues or asking for help, **never** paste:
- `as_token` / `hs_token` or your `registration.yaml`
- any `*.env` contents, access tokens, or WeChat credentials / QR codes

Redact them first. The bridges log with token/secret redaction
([`design01.md`](specs/design01.md) I.3).

### Supported versions
See the release/versioning policy in [`design01.md`](specs/design01.md) K.1. Only the latest
released version of each bridge receives security fixes.

### personal-WeChat — ToS / ban risk
The personal-WeChat bridge uses an **unofficial** protocol. Running it may violate
Tencent's Terms of Service and can result in **account suspension or ban**. It is
**experimental** and gated behind `allow_personal_wechat` / `ALLOW_PERSONAL_WECHAT`
(**off by default**). Use only in lab/test environments with **dedicated disposable
accounts**, never a primary account, and never treat it as production-ready
([`design01.md`](specs/design01.md) Part N; opt-in procedure in
[`deployment-ops.md`](operation/deployment-ops.md#personal-wechat-opt-in-experimental)).

---

## 10. Where to go next

- **Install / configure / uninstall** — [`installation.md`](installation.md).
- **Day-2 ops** (secrets, safe stop, backup/restore/upgrade, metrics, log rotation,
  personal-WeChat opt-in) — [`deployment-ops.md`](operation/deployment-ops.md).
- **DSH-Movie integration contract** (m.notice-ignore, backfill non-actionable,
  auto-accept invites, portal-state hint) — [`dsh-movie-contract.md`](specs/dsh-movie-contract.md).
- **Message-semantics rules (AMSS)** — [`adapter-message-semantics.md`](specs/adapter-message-semantics.md).
- **Design rationale** — [`design01.md`](specs/design01.md).
- **Security policy** — [§9 — Security](#9-security).
