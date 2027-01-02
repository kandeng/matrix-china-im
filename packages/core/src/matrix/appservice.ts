/**
 * The appservice transaction receiver (design.md E.1 / G.2) — the TypeScript
 * projection of the Rust `crates/wechat-bridge/src/matrix/{events,receiver}.rs`.
 *
 * `matrix-appservice`'s `AppService` emits per-event callbacks and hides the raw
 * `txnId` behind an internal dedup, so it cannot reproduce the Rust receiver's
 * exact transaction-level semantics. This module therefore hand-rolls the same
 * `PUT /_matrix/app/v1/transactions/{txnId}` surface over `node:http`: verify the
 * `hs_token`, dedup the `txnId` (the in-process LRU from Part H.4), apply the G.2
 * outbound filter + loop/echo guard, and dispatch admitted events to a handler.
 *
 * The core is the pure {@link processTransaction} — hermetically unit-tested with
 * an in-memory store and a recording handler — wrapped by a thin
 * {@link AppserviceRunner} for the real HTTP surface.
 */
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import type { Platform } from "../types.js";
import type { MappingStore, PortalRow } from "../store.js";
import type { HealthReport } from "../health.js";
import { PLATFORM_PREFIX } from "../ids.js";
import { asBotMxid } from "../registration.js";

/// ---------------------------------------------------------------------------
/// Wire types (mirror events.rs).
/// ---------------------------------------------------------------------------

/**
 * A single event Synapse pushes inside an appservice transaction. Fields are the
 * camelCase projection of the Matrix client-server wire format; {@link parseEvent}
 * reads the snake_case wire form. `stateKey` is present only on state events.
 */
export interface MatrixEvent {
  eventId: string;
  type: string;
  roomId: string;
  sender: string;
  /** Present only on state events (`m.room.member`, portal state, ...). */
  stateKey?: string;
  content: Record<string, unknown>;
  originServerTs?: number;
}

/** The `PUT /_matrix/app/v1/transactions/{txnId}` request body. */
export interface AppserviceTransaction {
  events: MatrixEvent[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** Parse one wire event (snake_case) into a {@link MatrixEvent}. */
export function parseEvent(raw: unknown): MatrixEvent {
  const r = asRecord(raw);
  const event: MatrixEvent = {
    eventId: asString(r.event_id),
    type: asString(r.type),
    roomId: asString(r.room_id),
    sender: asString(r.sender),
    content: asRecord(r.content),
  };
  // `state_key` is present (possibly "") only on state events.
  if (typeof r.state_key === "string") event.stateKey = r.state_key;
  if (typeof r.origin_server_ts === "number") event.originServerTs = r.origin_server_ts;
  return event;
}

/**
 * Parse a transaction body. A `{}` (or missing `events`) heartbeat yields an empty
 * event list — a no-op, never a throw.
 */
export function parseTransaction(raw: unknown): AppserviceTransaction {
  const r = asRecord(raw);
  const events = Array.isArray(r.events) ? r.events.map(parseEvent) : [];
  return { events };
}

/** The `m.room.message` `msgtype` (`content.msgtype`), if any. */
export function msgtype(event: MatrixEvent): string | undefined {
  const v = event.content.msgtype;
  return typeof v === "string" ? v : undefined;
}

/** The `m.room.message` text body (`content.body`), if any. */
export function body(event: MatrixEvent): string | undefined {
  const v = event.content.body;
  return typeof v === "string" ? v : undefined;
}

/**
 * Is this a timeline `m.room.message` (not a state event)? G.2 step 2 keeps only
 * these. Mirrors `MatrixEvent::is_room_message`.
 */
export function isRoomMessage(event: MatrixEvent): boolean {
  return event.type === "m.room.message" && event.stateKey === undefined;
}

/// ---------------------------------------------------------------------------
/// Receiver config + report (mirror receiver.rs).
/// ---------------------------------------------------------------------------

/** Static receiver configuration (registration identity + hs_token). */
export interface ReceiverConfig {
  /** The `hs_token` Synapse presents as `?access_token=` (E.1 verify). */
  hsToken: string;
  /** This bridge's platform (drives the ghost-namespace echo guard). */
  platform: Platform;
  /** The homeserver domain (to compute the AS-bot MXID for the echo guard). */
  homeserver: string;
}

/** Why a whole transaction was rejected before dispatch. */
export type RejectReason = "bad_token" | "duplicate_txn";

/** Outcome of processing one transaction. */
export interface TransactionReport {
  /** Events admitted (bridged `m.room.message` from a non-own sender). */
  admitted: number;
  /** Events skipped by the filter/echo guard/unbridged-room rule. */
  skipped: number;
  /** Set when the whole transaction was rejected (no dispatch happened). */
  rejected?: RejectReason;
}

/** The sink for admitted outbound events (the adapter enqueues into the FIFO outbox). */
export interface OutboundHandler {
  handle(portal: PortalRow, event: MatrixEvent): void;
}

/**
 * The control-room sink (design.md G.3 / I.11, M6). When an admitted event's room
 * is a configured control room, {@link processTransaction} hands it here INSTEAD
 * of forwarding it to a platform. Declared structurally (not imported from
 * `control-room-runtime.ts`) so the pure receiver never depends on the runtime
 * dispatcher — avoiding an import cycle.
 */
export interface ControlRoomSink {
  /** True when `roomId` is one of the configured control rooms. */
  isControlRoom(roomId: string): boolean;
  /** Accept a control-room event for (async) command dispatch. */
  submit(event: MatrixEvent): void;
  /** Await all in-flight control-room dispatches (drain/settle determinism). */
  settle(): Promise<void>;
}

/**
 * Extract the localpart from an `@local:domain` MXID (`null` when malformed).
 * Private: the receiver only needs it for the echo guard, and the core already
 * exports a (more lenient) `localpart` from `sender-prefix.ts`. This variant keeps
 * the exact Rust `receiver::localpart` semantics (empty/absent localpart → null).
 */
function mxidLocalpart(mxid: string): string | null {
  if (!mxid.startsWith("@")) return null;
  const rest = mxid.slice(1);
  const idx = rest.indexOf(":");
  if (idx < 0) return null;
  const local = rest.slice(0, idx);
  return local.length > 0 ? local : null;
}

/**
 * G.2 step 2 echo/loop guard: is `sender` one of the bridge's OWN identities — its
 * AS bot, or a ghost inside its reserved namespace (`@<prefix>_...`)? The DSH-Movie
 * bot and human operators are NOT own senders and are forwarded.
 */
export function isOwnSender(sender: string, cfg: ReceiverConfig): boolean {
  if (sender === asBotMxid(cfg.platform, cfg.homeserver)) return true;
  const lp = mxidLocalpart(sender);
  return lp !== null && lp.startsWith(`${PLATFORM_PREFIX[cfg.platform]}_`);
}

/// ---------------------------------------------------------------------------
/// TxnDeduper — the in-process LRU (mirror persist/dedup.rs TxnDeduper).
/// ---------------------------------------------------------------------------

/**
 * DEDUP-3 (bridge-replay layer): a bounded LRU of seen appservice `txnId`s.
 * Replays (same `txnId`) MUST be idempotent: the second delivery produces no
 * additional remote send. Intentionally not durable — a restart re-accepts a
 * txnId, which is safe because the durable dedup table + idempotency key still
 * suppress the duplicate remote effect.
 */
export class TxnDeduper {
  private readonly order: string[] = [];
  private readonly seen = new Set<string>();
  constructor(private readonly cap: number) {}

  /**
   * Returns `true` if `txnId` was already seen (a replay → caller MUST no-op);
   * otherwise records it (evicting the oldest entry past capacity) and returns
   * `false`. A `cap` of 0 disables retention (nothing is ever a duplicate).
   */
  isDuplicateAndMark(txnId: string): boolean {
    if (this.seen.has(txnId)) return true;
    if (this.cap === 0) return false;
    this.seen.add(txnId);
    this.order.push(txnId);
    while (this.order.length > this.cap) {
      const oldest = this.order.shift();
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return false;
  }

  /** Number of txnIds currently retained. */
  len(): number {
    return this.seen.size;
  }
}

/// ---------------------------------------------------------------------------
//> The pure transaction pipeline (mirror process_transaction).
/// ---------------------------------------------------------------------------

/**
 * The pure transaction pipeline. Verifies the token, dedups the txn id, then
 * filters + resolves + dispatches each event. Never touches the network.
 */
export function processTransaction(
  cfg: ReceiverConfig,
  txnId: string,
  accessToken: string,
  transaction: AppserviceTransaction,
  store: MappingStore,
  dedup: TxnDeduper,
  handler: OutboundHandler,
  controlRoom?: ControlRoomSink,
): TransactionReport {
  // 1. hs_token verify — a mismatch is a hard reject.
  if (accessToken !== cfg.hsToken) {
    return { admitted: 0, skipped: 0, rejected: "bad_token" };
  }
  // 2. txnId dedup — a replay is answered 200 but never re-dispatched (H.4).
  if (dedup.isDuplicateAndMark(txnId)) {
    return { admitted: 0, skipped: 0, rejected: "duplicate_txn" };
  }
  // 3. filter + resolve + dispatch.
  const report: TransactionReport = { admitted: 0, skipped: 0 };
  for (const event of transaction.events) {
    if (!isRoomMessage(event)) {
      report.skipped += 1;
      continue;
    }
    if (isOwnSender(event.sender, cfg)) {
      report.skipped += 1;
      continue;
    }
    // G.3/I.11: a control-room event is dispatched to the operator command
    // handler, NOT forwarded to a platform (checked before the portal lookup).
    if (controlRoom && controlRoom.isControlRoom(event.roomId)) {
      controlRoom.submit(event);
      report.admitted += 1;
      continue;
    }
    const portal = store.getPortalByRoom(event.roomId);
    if (portal) {
      handler.handle(portal, event);
      report.admitted += 1;
    } else {
      // Unbridged room (G.2 step 3) → drop, never forward.
      report.skipped += 1;
    }
  }
  return report;
}

/// ---------------------------------------------------------------------------
/// Registration loading (minimal, dependency-free flat-key YAML reader).
/// ---------------------------------------------------------------------------

/** The flat identity fields this bridge needs from `registration.yaml`. */
export interface RegistrationFields {
  id: string;
  asToken: string;
  hsToken: string;
  url: string;
  senderLocalpart: string;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

/**
 * Read the flat scalar keys from a `registration.yaml` (the shape emitted by
 * `serializeRegistration`). Namespaces are ignored here — the echo guard derives
 * the namespace from the platform prefix, not the YAML.
 */
export function parseRegistrationYaml(text: string): RegistrationFields {
  const fields: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (m && !(m[2] === "" || m[2].startsWith("[") || m[2].startsWith("|"))) {
      fields[m[1]] = unquote(m[2]);
    }
  }
  return {
    id: fields.id ?? "",
    asToken: fields.as_token ?? "",
    hsToken: fields.hs_token ?? "",
    url: fields.url ?? "",
    senderLocalpart: fields.sender_localpart ?? "",
  };
}

/** Load + parse a `registration.yaml` from disk. */
export function loadRegistration(path: string): RegistrationFields {
  return parseRegistrationYaml(readFileSync(path, "utf8"));
}

/// ---------------------------------------------------------------------------
/// AppserviceRunner — the node:http transaction server (mirror receiver router).
/// ---------------------------------------------------------------------------

export interface AppserviceRunnerOptions {
  cfg: ReceiverConfig;
  store: MappingStore;
  handler: OutboundHandler;
  /** Bounds the in-process `txnId` LRU (H.4). Default 4096. */
  dedupCap?: number | undefined;
  /** G.3/I.11 control-room sink (M6). When absent, control rooms are not honored. */
  controlRoom?: ControlRoomSink | undefined;
  /**
   * I.1 `/health` provider (M6). When present, `GET /health` is served on the SAME
   * loopback listener; the report's `httpStatus` drives the response code.
   */
  health?: (() => HealthReport | Promise<HealthReport>) | undefined;
  /**
   * I.6 Tier-2 `/metrics` provider (M6). When present (Prometheus enabled),
   * `GET /metrics` returns the text exposition; when absent the route 404s.
   */
  metrics?: (() => string) | undefined;
}

const TXN_PATH_RE = /^\/_matrix\/app\/v1\/transactions\/([^/]+)$/;

/**
 * The appservice HTTP surface: `PUT /_matrix/app/v1/transactions/{txnId}`. A thin
 * wrapper over the pure {@link processTransaction}; bad token → 403, everything
 * else (including a duplicate txn) → idempotent 200.
 */
export class AppserviceRunner {
  private readonly cfg: ReceiverConfig;
  private readonly store: MappingStore;
  private readonly handler: OutboundHandler;
  private readonly dedup: TxnDeduper;
  private readonly controlRoom: ControlRoomSink | undefined;
  private readonly health: (() => HealthReport | Promise<HealthReport>) | undefined;
  private readonly metrics: (() => string) | undefined;
  private server: Server | undefined;

  constructor(opts: AppserviceRunnerOptions) {
    this.cfg = opts.cfg;
    this.store = opts.store;
    this.handler = opts.handler;
    this.dedup = new TxnDeduper(opts.dedupCap ?? 4096);
    this.controlRoom = opts.controlRoom;
    this.health = opts.health;
    this.metrics = opts.metrics;
  }

  /** Run one parsed transaction through the pure pipeline. */
  process(txnId: string, accessToken: string, transaction: AppserviceTransaction): TransactionReport {
    return processTransaction(
      this.cfg,
      txnId,
      accessToken,
      transaction,
      this.store,
      this.dedup,
      this.handler,
      this.controlRoom,
    );
  }

  /** Await all in-flight control-room dispatches (no-op when unset). */
  async settle(): Promise<void> {
    await this.controlRoom?.settle();
  }

  /** The `node:http` request listener (exposed for in-process testing). */
  listener(): (req: IncomingMessage, res: ServerResponse) => void {
    return (req, res) => {
      void this.handle(req, res);
    };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    // I.1 `/health` + I.6 Tier-2 `/metrics` share the SAME loopback listener (M6).
    if (req.method === "GET" && url.pathname === "/health") {
      if (!this.health) {
        writeNotFound(res);
        return;
      }
      const report = await this.health();
      res.writeHead(report.httpStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(report));
      return;
    }
    if (req.method === "GET" && url.pathname === "/metrics") {
      if (!this.metrics) {
        writeNotFound(res);
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(this.metrics());
      return;
    }
    const match = TXN_PATH_RE.exec(url.pathname);
    if (!match || req.method !== "PUT") {
      writeNotFound(res);
      return;
    }
    const txnId = decodeURIComponent(match[1]);
    const accessToken = extractHsToken(req, url);
    let raw: unknown;
    try {
      raw = JSON.parse(await readBody(req));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ errcode: "M_BAD_JSON", error: "malformed body" }));
      return;
    }
    const report = this.process(txnId, accessToken, parseTransaction(raw));
    // A bad token is the only hard failure; a duplicate txn is idempotent-200.
    const status = report.rejected === "bad_token" ? 403 : 200;
    res.writeHead(status, { "content-type": "application/json" });
    res.end("{}");
  }

  /** Start listening; resolves with the bound port (0 → ephemeral). */
  start(port: number, hostname = "127.0.0.1"): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer(this.listener());
      server.once("error", reject);
      server.listen(port, hostname, () => {
        this.server = server;
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : port);
      });
    });
  }

  /** Stop listening. */
  stop(): Promise<void> {
    return new Promise((resolve) => {
      const server = this.server;
      this.server = undefined;
      if (!server) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  }
}

/** Write the standard `M_NOT_FOUND` 404 (unknown endpoint / disabled route). */
function writeNotFound(res: ServerResponse): void {
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ errcode: "M_NOT_FOUND", error: "unknown endpoint" }));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Resolve the presented `hs_token` from EITHER the legacy `?access_token=` query
 * param OR the `Authorization: Bearer <hs_token>` header (MSC2684). Synapse 1.157+
 * authenticates appservice requests via the header; older homeservers (and this
 * repo's own synthetic `putTransaction` probes) use the query param. Accepting both
 * keeps the receiver portable across homeserver versions.
 */
function extractHsToken(req: IncomingMessage, url: URL): string {
  const fromQuery = url.searchParams.get("access_token");
  if (fromQuery) return fromQuery;
  const auth = req.headers["authorization"];
  if (typeof auth === "string") {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  return "";
}
