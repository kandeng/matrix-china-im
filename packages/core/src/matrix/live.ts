/**
 * The live intent factory (design.md E.1 / M5 Batch D).
 *
 * {@link AppserviceMatrixClient} is built on a structural {@link IntentLike} seam so
 * the offline core never loads a real homeserver client. This module supplies the
 * LIVE implementation of that seam over `@vector-im/matrix-bot-sdk`: one bot-sdk
 * `MatrixClient` per identity, ghost clients AS-masqueraded via `impersonateUserId`
 * (the `?user_id=` override — the same mechanism the Rust `LiveMatrixClient` uses),
 * and the bot client left un-impersonated.
 *
 * Hermeticity: `@vector-im/matrix-bot-sdk` is imported ONLY *dynamically* inside
 * {@link createAppserviceIntentFactory} (plus erased `import type`s), so merely
 * importing this module — or the matrix barrel that re-exports it — never loads the
 * CJS SDK. The factory is only ever awaited by a live boot (Batch D), never by the
 * offline suite.
 */
import type { MatrixClient as BotSdkMatrixClient } from "@vector-im/matrix-bot-sdk";
import type { BotMatrixClientLike, IntentLike } from "./client.js";

export interface LiveIntentOptions {
  /** The homeserver base URL, e.g. `http://127.0.0.1:8008`. */
  homeserverUrl: string;
  /** The appservice `as_token` (authorizes the `?user_id=` masquerade). */
  asToken: string;
  /** The AS bot MXID (`@matrix-china-<label>:<domain>`) — never impersonated. */
  botUserId: string;
}

/** The factory shape {@link AppserviceMatrixClient} consumes. */
export type IntentFactory = (userId: string) => IntentLike;

/** Localpart of an `@local:domain` MXID (empty when malformed). */
function localpartOf(userId: string): string {
  const at = userId.startsWith("@") ? userId.slice(1) : userId;
  const idx = at.indexOf(":");
  return idx >= 0 ? at.slice(0, idx) : at;
}

/** True when a register failure is `M_USER_IN_USE` (ghost already provisioned). */
function isUserInUse(err: unknown): boolean {
  if (err && typeof err === "object") {
    const body = (err as { body?: unknown }).body;
    if (body && typeof body === "object") {
      return (body as { errcode?: unknown }).errcode === "M_USER_IN_USE";
    }
  }
  return false;
}

/**
 * Adapt one bot-sdk client into the structural {@link IntentLike} the core seam
 * expects. The bot-sdk `m.room.member` content field is `displayname`; the core
 * {@link BotMatrixClientLike} projects it as `display_name`, so it is remapped here
 * at the boundary.
 */
function buildIntent(client: BotSdkMatrixClient, userId: string): IntentLike {
  // masb-Intent parity: the inbound pipeline INVITES a ghost but Synapse does not
  // auto-join an invited user, and `sendEvent`/`sendStateEvent` require
  // membership=join. So join the intent's user to the room before any write
  // (idempotent; cached per intent to avoid a redundant round-trip per event).
  const joined = new Set<string>();
  const ensureJoined = async (roomId: string): Promise<void> => {
    if (joined.has(roomId)) return;
    await client.joinRoom(roomId);
    joined.add(roomId);
  };

  const matrixClient: BotMatrixClientLike = {
    getUserProfile: (u: string) => client.getUserProfile(u),
    getRoomMembers: async (roomId: string) => {
      const members = await client.getRoomMembers(roomId);
      return members.map((m) => {
        const content: { display_name?: string } = {};
        const dn = m.content?.displayname;
        if (dn !== undefined) content.display_name = dn;
        return { membershipFor: m.membershipFor, membership: m.membership, content };
      });
    },
    uploadContent: (data: Uint8Array, contentType?: string, filename?: string) =>
      client.uploadContent(Buffer.from(data), contentType, filename),
    downloadContent: (mxcUrl: string) => client.downloadContent(mxcUrl),
    getRoomStateEvent: (roomId: string, type: string, stateKey: string) =>
      client.getRoomStateEvent(roomId, type, stateKey),
  };

  return {
    userId,
    matrixClient,
    ensureRegistered: async () => {
      try {
        await client.doRequest("POST", "/_matrix/client/v3/register", null, {
          type: "m.login.application_service",
          username: localpartOf(userId),
          inhibit_login: true,
        });
      } catch (err) {
        // Idempotent: a ghost already in use is a success.
        if (!isUserInUse(err)) throw err;
      }
    },
    createRoom: async (opts) => ({
      room_id: await client.createRoom(opts.options as never),
    }),
    sendEvent: async (roomId, type, content) => {
      await ensureJoined(roomId);
      return { event_id: await client.sendEvent(roomId, type, content) };
    },
    sendStateEvent: async (roomId, type, skey, content) => {
      await ensureJoined(roomId);
      return { event_id: await client.sendStateEvent(roomId, type, skey, content) };
    },
    // bot-sdk arg order is (userId, roomId).
    invite: async (roomId, target) => client.inviteUser(target, roomId),
    setDisplayName: async (name) => client.setDisplayName(name),
    setAvatarUrl: async (url) => client.setAvatarUrl(url),
  };
}

/**
 * Build the LIVE {@link IntentFactory} for an appservice. Lazily imports the
 * bot-sdk, then mints (and caches) one intent per user id: the AS bot stays
 * un-impersonated, every ghost is masqueraded via `impersonateUserId`.
 */
export async function createAppserviceIntentFactory(
  opts: LiveIntentOptions,
): Promise<IntentFactory> {
  const sdk = await import("@vector-im/matrix-bot-sdk");
  const cache = new Map<string, IntentLike>();
  return (userId: string): IntentLike => {
    const cached = cache.get(userId);
    if (cached) return cached;
    const client = new sdk.MatrixClient(opts.homeserverUrl, opts.asToken);
    if (userId !== opts.botUserId) client.impersonateUserId(userId);
    const intent = buildIntent(client, userId);
    cache.set(userId, intent);
    return intent;
  };
}
