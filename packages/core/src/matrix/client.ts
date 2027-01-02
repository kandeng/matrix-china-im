/**
 * The Matrix client port (design.md E.1) — the TypeScript projection of the Rust
 * `crates/wechat-bridge/src/matrix/client.rs` seam.
 *
 * An injectable boundary over the live homeserver client. Three shapes share one
 * interface:
 *   - {@link MatrixClient}: the 12-method port (E.1 capability table), mirrored
 *     method-for-method from the Rust trait so the conformance suite can hold both
 *     implementations to the same contract.
 *   - {@link AppserviceMatrixClient}: the real implementation, built on
 *     `matrix-appservice-bridge` `Intent`s (which wrap a `@vector-im/matrix-bot-sdk`
 *     `MatrixClient`). Ghost writes are AS-identity-asserted via the intent's
 *     `?user_id=` masquerading — the exact mechanism the Rust `LiveMatrixClient`
 *     uses. It depends on masb only *structurally* (the {@link IntentLike} /
 *     {@link BotMatrixClientLike} interfaces), so importing this module never pulls
 *     the CJS bridge into the offline core.
 *   - {@link FakeMatrixClient}: a hermetic, call-recording double for the offline
 *     suite (no network, no live adapter).
 */
import type { CreateRoomRequest } from "../provisioning.js";

/** A room member's membership state (G.1 step 4a reconciliation). */
export type Membership = "join" | "invite" | "leave" | "ban";

/** One `(userId, membership)` entry of a room's member list. */
export interface MemberState {
  userId: string;
  membership: Membership;
}

/**
 * A room's `m.room.power_levels` projection (I.11 authz layer 1). Only the fields
 * the control-room PL gate needs: the per-user overrides and the default.
 */
export interface RoomPowerLevels {
  /** `users_default` (0 when unset). */
  usersDefault: number;
  /** Per-user PL overrides (`users`). */
  users: Record<string, number>;
}

/** A user's effective power level (their override, else the room default). */
export function powerLevelFor(pl: RoomPowerLevels, userId: string): number {
  return pl.users[userId] ?? pl.usersDefault;
}

/** Parse an `m.room.power_levels` state-event content into {@link RoomPowerLevels}. */
export function parsePowerLevels(content: Record<string, unknown>): RoomPowerLevels {
  const usersDefault = typeof content.users_default === "number" ? content.users_default : 0;
  const users: Record<string, number> = {};
  const raw = content.users;
  if (raw && typeof raw === "object") {
    for (const [userId, level] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof level === "number") users[userId] = level;
    }
  }
  return { usersDefault, users };
}

/** The `m.login.application_service` register body (E.1 hand-rolled fallback). */
export interface GhostRegister {
  type: "m.login.application_service";
  username: string;
}

/** Why a {@link MatrixClient} operation failed (mirrors the Rust `MatrixError`). */
export type MatrixErrorKind = "http" | "not_found" | "media" | "other";

/** Errors surfaced by a {@link MatrixClient} operation. */
export class MatrixError extends Error {
  readonly kind: MatrixErrorKind;
  readonly status?: number;
  readonly body?: string;

  constructor(kind: MatrixErrorKind, message: string, status?: number, body?: string) {
    super(message);
    this.name = "MatrixError";
    this.kind = kind;
    if (status !== undefined) this.status = status;
    if (body !== undefined) this.body = body;
  }

  static http(status: number, body: string): MatrixError {
    return new MatrixError("http", `homeserver returned ${status}: ${body}`, status, body);
  }
  static notFound(what: string): MatrixError {
    return new MatrixError("not_found", `not found: ${what}`);
  }
  static media(what: string): MatrixError {
    return new MatrixError("media", `media error: ${what}`);
  }
  static other(what: string): MatrixError {
    return new MatrixError("other", what);
  }
}

/**
 * The Matrix homeserver client seam (E.1). Implementations: the live
 * {@link AppserviceMatrixClient} and {@link FakeMatrixClient} (tests). Signatures
 * mirror the Rust `MatrixClient` trait exactly.
 */
export interface MatrixClient {
  /** E.2 portal creation as the AS bot; returns the new `room_id`. */
  createRoom(req: CreateRoomRequest): Promise<string>;
  /** AS identity-asserted ghost register (`type: m.login.application_service`). */
  registerUser(register: GhostRegister): Promise<void>;
  /** `PUT /profile/{userId}/displayname` (as the ghost's virtual client). */
  setDisplayName(userId: string, displayName: string): Promise<void>;
  /** `PUT /profile/{userId}/avatar_url` (MXC). */
  setAvatarUrl(userId: string, mxc: string): Promise<void>;
  /** Idempotent invite (E.2 auto-invite / G.1 4a re-invite). */
  invite(roomId: string, userId: string): Promise<void>;
  /** Send a timeline event as `sender`; returns the `event_id`. */
  sendEvent(
    roomId: string,
    sender: string,
    eventType: string,
    content: Record<string, unknown>,
  ): Promise<string>;
  /** Send a state event as `sender` (e.g. `im.matrix_china.portal`); returns id. */
  sendStateEvent(
    roomId: string,
    sender: string,
    eventType: string,
    stateKey: string,
    content: Record<string, unknown>,
  ): Promise<string>;
  /** G.4 step 2: global profile display name (`null` when unset). */
  getDisplayName(userId: string): Promise<string | null>;
  /** G.4 step 1: room-specific `m.room.member` display name (`null` when unset). */
  getRoomMemberDisplayName(roomId: string, userId: string): Promise<string | null>;
  /** G.1 step 4a: the room's current member list for reconcile/re-invite. */
  getMembers(roomId: string): Promise<MemberState[]>;
  /** I.11 authz: the room's `m.room.power_levels` (per-user overrides + default). */
  getPowerLevels(roomId: string): Promise<RoomPowerLevels>;
  /** F.1 inbound step 4: upload bytes → `mxc://` URI (as `sender`). */
  uploadMedia(sender: string, mimetype: string, bytes: Uint8Array): Promise<string>;
  /** F.1 outbound step 2: download an `mxc://` URI's bytes. */
  downloadMedia(mxc: string): Promise<Uint8Array>;
}

/// ---------------------------------------------------------------------------
/// FakeMatrixClient — the offline, call-recording double (mirrors the Rust fake).
/// ---------------------------------------------------------------------------

/** A recorded {@link MatrixClient} invocation (for test assertions). */
export type Call =
  | { kind: "createRoom"; req: CreateRoomRequest }
  | { kind: "registerUser"; register: GhostRegister }
  | { kind: "setDisplayName"; userId: string; displayName: string }
  | { kind: "setAvatarUrl"; userId: string; mxc: string }
  | { kind: "invite"; roomId: string; userId: string }
  | { kind: "sendEvent"; roomId: string; sender: string; eventType: string; content: Record<string, unknown> }
  | {
      kind: "sendStateEvent";
      roomId: string;
      sender: string;
      eventType: string;
      stateKey: string;
      content: Record<string, unknown>;
    }
  | { kind: "getDisplayName"; userId: string }
  | { kind: "getRoomMemberDisplayName"; roomId: string; userId: string }
  | { kind: "getMembers"; roomId: string }
  | { kind: "getPowerLevels"; roomId: string }
  | { kind: "uploadMedia"; sender: string; mimetype: string; size: number }
  | { kind: "downloadMedia"; mxc: string };

/**
 * A hermetic, call-recording {@link MatrixClient} double. Canned responses are set
 * up-front; every invocation is recorded and inspectable via {@link FakeMatrixClient.calls}.
 */
export class FakeMatrixClient implements MatrixClient {
  private readonly recorded: Call[] = [];
  private nextRoomId = "!room:localhost";
  private eventSeq = 0;
  private mxcSeq = 0;
  private readonly profileNames = new Map<string, string>();
  private readonly memberNames = new Map<string, string>();
  private readonly members = new Map<string, MemberState[]>();
  private readonly powerLevels = new Map<string, RoomPowerLevels>();
  private readonly media = new Map<string, Uint8Array>();

  /** Set the `room_id` returned by the next {@link MatrixClient.createRoom}. */
  withRoomId(roomId: string): this {
    this.nextRoomId = roomId;
    return this;
  }
  /** Seed a global profile display name (G.4 step 2 response). */
  withProfileName(userId: string, name: string): this {
    this.profileNames.set(userId, name);
    return this;
  }
  /** Seed a room member's display name (G.4 step 1 response). */
  withMemberName(roomId: string, userId: string, name: string): this {
    this.memberNames.set(`${roomId}\u0000${userId}`, name);
    return this;
  }
  /** Seed a room's member list (G.1 step 4a response). */
  withMembers(roomId: string, members: MemberState[]): this {
    this.members.set(roomId, members);
    return this;
  }
  /** Seed a room's power levels (I.11 authz response). */
  withPowerLevels(roomId: string, pl: RoomPowerLevels): this {
    this.powerLevels.set(roomId, pl);
    return this;
  }
  /** Seed downloadable media for an MXC URI. */
  withMedia(mxc: string, bytes: Uint8Array): this {
    this.media.set(mxc, bytes);
    return this;
  }
  /** All recorded calls, in invocation order. */
  calls(): Call[] {
    return [...this.recorded];
  }

  async createRoom(req: CreateRoomRequest): Promise<string> {
    this.recorded.push({ kind: "createRoom", req });
    return this.nextRoomId;
  }
  async registerUser(register: GhostRegister): Promise<void> {
    this.recorded.push({ kind: "registerUser", register });
  }
  async setDisplayName(userId: string, displayName: string): Promise<void> {
    this.recorded.push({ kind: "setDisplayName", userId, displayName });
  }
  async setAvatarUrl(userId: string, mxc: string): Promise<void> {
    this.recorded.push({ kind: "setAvatarUrl", userId, mxc });
  }
  async invite(roomId: string, userId: string): Promise<void> {
    this.recorded.push({ kind: "invite", roomId, userId });
  }
  async sendEvent(
    roomId: string,
    sender: string,
    eventType: string,
    content: Record<string, unknown>,
  ): Promise<string> {
    this.recorded.push({ kind: "sendEvent", roomId, sender, eventType, content });
    this.eventSeq += 1;
    return `$evt${this.eventSeq}`;
  }
  async sendStateEvent(
    roomId: string,
    sender: string,
    eventType: string,
    stateKey: string,
    content: Record<string, unknown>,
  ): Promise<string> {
    this.recorded.push({ kind: "sendStateEvent", roomId, sender, eventType, stateKey, content });
    this.eventSeq += 1;
    return `$state${this.eventSeq}`;
  }
  async getDisplayName(userId: string): Promise<string | null> {
    this.recorded.push({ kind: "getDisplayName", userId });
    return this.profileNames.get(userId) ?? null;
  }
  async getRoomMemberDisplayName(roomId: string, userId: string): Promise<string | null> {
    this.recorded.push({ kind: "getRoomMemberDisplayName", roomId, userId });
    return this.memberNames.get(`${roomId}\u0000${userId}`) ?? null;
  }
  async getMembers(roomId: string): Promise<MemberState[]> {
    this.recorded.push({ kind: "getMembers", roomId });
    return this.members.get(roomId) ?? [];
  }
  async getPowerLevels(roomId: string): Promise<RoomPowerLevels> {
    this.recorded.push({ kind: "getPowerLevels", roomId });
    return this.powerLevels.get(roomId) ?? { usersDefault: 0, users: {} };
  }
  async uploadMedia(sender: string, mimetype: string, bytes: Uint8Array): Promise<string> {
    this.recorded.push({ kind: "uploadMedia", sender, mimetype, size: bytes.length });
    this.mxcSeq += 1;
    const mxc = `mxc://localhost/fake${this.mxcSeq}`;
    this.media.set(mxc, bytes);
    return mxc;
  }
  async downloadMedia(mxc: string): Promise<Uint8Array> {
    this.recorded.push({ kind: "downloadMedia", mxc });
    const bytes = this.media.get(mxc);
    if (!bytes) throw MatrixError.notFound(mxc);
    return bytes;
  }
}

/// ---------------------------------------------------------------------------
/// AppserviceMatrixClient — the live implementation over matrix-appservice-bridge.
/// ---------------------------------------------------------------------------

/**
 * The structural slice of a `@vector-im/matrix-bot-sdk` `MatrixClient` this port
 * needs. Declared structurally (not imported) so the offline core never loads the
 * CJS bridge; the live boot layer passes a real client that satisfies it.
 */
export interface BotMatrixClientLike {
  getUserProfile(userId: string): Promise<{ displayname?: string; avatar_url?: string }>;
  getRoomMembers(
    roomId: string,
  ): Promise<Array<{ membershipFor: string; membership: string; content?: { display_name?: string } }>>;
  getRoomStateEvent(
    roomId: string,
    type: string,
    stateKey: string,
  ): Promise<Record<string, unknown>>;
  uploadContent(data: Uint8Array, contentType?: string, filename?: string): Promise<string>;
  downloadContent(mxcUrl: string): Promise<{ data: Uint8Array; contentType: string }>;
}

/**
 * The structural slice of a `matrix-appservice-bridge` `Intent`. Its methods
 * auto-impersonate the intent's user (the AS `?user_id=` masquerade), and
 * `ensureRegistered` provisions a ghost in the reserved namespace.
 */
export interface IntentLike {
  readonly userId: string;
  readonly matrixClient: BotMatrixClientLike;
  ensureRegistered(forceRegister?: boolean): Promise<unknown>;
  createRoom(opts: { createAsClient?: boolean; options?: Record<string, unknown> }): Promise<{ room_id: string }>;
  sendEvent(roomId: string, type: string, content: Record<string, unknown>): Promise<{ event_id: string }>;
  sendStateEvent(
    roomId: string,
    type: string,
    skey: string,
    content: Record<string, unknown>,
  ): Promise<{ event_id: string }>;
  invite(roomId: string, target: string): Promise<unknown>;
  setDisplayName(name: string): Promise<unknown>;
  setAvatarUrl(url: string): Promise<unknown>;
}

export interface AppserviceMatrixClientConfig {
  /** The homeserver domain, used to build a ghost MXID from its localpart. */
  homeserver: string;
  /** The AS bot MXID (the E.2 room creator / inviter). */
  botUserId: string;
  /** Intent factory: returns the (auto-impersonating) intent for a user id. */
  intents: (userId: string) => IntentLike;
}

/** Normalise a bot-sdk membership string; `null` when not one of ours. */
export function normalizeMembership(raw: string): Membership | null {
  switch (raw) {
    case "join":
    case "invite":
    case "leave":
    case "ban":
      return raw;
    default:
      return null;
  }
}

/** Extract a status code from an unknown thrown value (bot-sdk `MatrixError`). */
function statusCodeOf(err: unknown): number | undefined {
  if (err && typeof err === "object") {
    const candidate = (err as { statusCode?: unknown }).statusCode;
    if (typeof candidate === "number") return candidate;
  }
  return undefined;
}

/** Map an unknown thrown value onto a {@link MatrixError}. */
export function toMatrixError(err: unknown): MatrixError {
  if (err instanceof MatrixError) return err;
  const status = statusCodeOf(err);
  const message = err instanceof Error ? err.message : String(err);
  if (status !== undefined) return MatrixError.http(status, message);
  return MatrixError.other(message);
}

/**
 * The live {@link MatrixClient} over `matrix-appservice-bridge`. Ghost writes go
 * through the per-user {@link IntentLike} (AS-identity asserted); reads and media
 * go through the bot's underlying {@link BotMatrixClientLike}. Errors are mapped to
 * {@link MatrixError} so the outbound retry layer can classify them.
 */
export class AppserviceMatrixClient implements MatrixClient {
  constructor(private readonly cfg: AppserviceMatrixClientConfig) {}

  private intent(userId: string): IntentLike {
    return this.cfg.intents(userId);
  }
  private bot(): IntentLike {
    return this.intent(this.cfg.botUserId);
  }
  private botClient(): BotMatrixClientLike {
    return this.bot().matrixClient;
  }
  private ghostMxid(username: string): string {
    return `@${username}:${this.cfg.homeserver}`;
  }

  async createRoom(req: CreateRoomRequest): Promise<string> {
    try {
      const res = await this.bot().createRoom({ options: req as unknown as Record<string, unknown> });
      return res.room_id;
    } catch (err) {
      throw toMatrixError(err);
    }
  }

  async registerUser(register: GhostRegister): Promise<void> {
    try {
      // Idempotent: masb's ensureRegistered swallows M_USER_IN_USE.
      await this.intent(this.ghostMxid(register.username)).ensureRegistered();
    } catch (err) {
      throw toMatrixError(err);
    }
  }

  async setDisplayName(userId: string, displayName: string): Promise<void> {
    try {
      await this.intent(userId).setDisplayName(displayName);
    } catch (err) {
      throw toMatrixError(err);
    }
  }

  async setAvatarUrl(userId: string, mxc: string): Promise<void> {
    try {
      await this.intent(userId).setAvatarUrl(mxc);
    } catch (err) {
      throw toMatrixError(err);
    }
  }

  async invite(roomId: string, userId: string): Promise<void> {
    try {
      await this.bot().invite(roomId, userId);
    } catch (err) {
      const mapped = toMatrixError(err);
      // A 403 usually means "already invited/joined" — treat as idempotent.
      if (mapped.kind === "http" && mapped.status === 403) return;
      throw mapped;
    }
  }

  async sendEvent(
    roomId: string,
    sender: string,
    eventType: string,
    content: Record<string, unknown>,
  ): Promise<string> {
    try {
      const res = await this.intent(sender).sendEvent(roomId, eventType, content);
      return res.event_id;
    } catch (err) {
      throw toMatrixError(err);
    }
  }

  async sendStateEvent(
    roomId: string,
    sender: string,
    eventType: string,
    stateKey: string,
    content: Record<string, unknown>,
  ): Promise<string> {
    try {
      const res = await this.intent(sender).sendStateEvent(roomId, eventType, stateKey, content);
      return res.event_id;
    } catch (err) {
      throw toMatrixError(err);
    }
  }

  async getDisplayName(userId: string): Promise<string | null> {
    try {
      const profile = await this.botClient().getUserProfile(userId);
      return profile.displayname ?? null;
    } catch (err) {
      const mapped = toMatrixError(err);
      if (mapped.kind === "http" && mapped.status === 404) return null;
      throw mapped;
    }
  }

  async getRoomMemberDisplayName(roomId: string, userId: string): Promise<string | null> {
    try {
      const members = await this.botClient().getRoomMembers(roomId);
      const match = members.find((m) => m.membershipFor === userId);
      return match?.content?.display_name ?? null;
    } catch (err) {
      const mapped = toMatrixError(err);
      if (mapped.kind === "http" && mapped.status === 404) return null;
      throw mapped;
    }
  }

  async getMembers(roomId: string): Promise<MemberState[]> {
    try {
      const members = await this.botClient().getRoomMembers(roomId);
      const out: MemberState[] = [];
      for (const m of members) {
        const membership = normalizeMembership(m.membership);
        if (membership) out.push({ userId: m.membershipFor, membership });
      }
      return out;
    } catch (err) {
      throw toMatrixError(err);
    }
  }

  async getPowerLevels(roomId: string): Promise<RoomPowerLevels> {
    try {
      const content = await this.botClient().getRoomStateEvent(roomId, "m.room.power_levels", "");
      return parsePowerLevels(content);
    } catch (err) {
      const mapped = toMatrixError(err);
      // No power-levels state → every user is at the default (0).
      if (mapped.kind === "http" && mapped.status === 404) return { usersDefault: 0, users: {} };
      throw mapped;
    }
  }

  async uploadMedia(sender: string, mimetype: string, bytes: Uint8Array): Promise<string> {
    try {
      return await this.intent(sender).matrixClient.uploadContent(bytes, mimetype);
    } catch (err) {
      const mapped = toMatrixError(err);
      throw mapped.kind === "http" ? mapped : MatrixError.media(mapped.message);
    }
  }

  async downloadMedia(mxc: string): Promise<Uint8Array> {
    try {
      const res = await this.botClient().downloadContent(mxc);
      return res.data;
    } catch (err) {
      const mapped = toMatrixError(err);
      if (mapped.kind === "http" && mapped.status === 404) throw MatrixError.notFound(mxc);
      throw mapped.kind === "http" ? mapped : MatrixError.media(mapped.message);
    }
  }
}
