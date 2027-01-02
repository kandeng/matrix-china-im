/**
 * Matrix Client-Server port for the relay bot (design02 Part B).
 *
 * The relay is a **Client-Server bot**, not an application service, so it talks to
 * Synapse with a normal access token over the CS API: `/sync` (the net-new
 * capability), transactional `PUT .../send`, member/profile reads, and state
 * get/put for hub adoption (Part T).
 *
 * {@link MatrixClientPort} is the injected seam: {@link HttpMatrixClient} is the
 * production `fetch` impl; offline tests supply a fake. Errors are normalized to
 * {@link MatrixClientError} with a `retriable` flag the retry queue (Part I) uses:
 * 429/5xx/network → retriable; other 4xx → terminal.
 */
import type { RoomMemberState } from "@matrix-china-im/core";
import type { MatrixEvent } from "./types.js";

/** The `/sync` response slice the relay consumes. */
export interface SyncResponse {
  next_batch: string;
  rooms?: {
    join?: Record<string, JoinedRoom>;
    invite?: Record<string, unknown>;
    leave?: Record<string, unknown>;
  };
}

export interface JoinedRoom {
  timeline?: {
    events: MatrixEvent[];
    limited?: boolean;
    prev_batch?: string;
  };
  state?: { events: MatrixEvent[] };
}

export interface SyncOptions {
  since?: string;
  timeoutMs?: number;
  /** Full-state filter for the bounded initial sync (Part J / P #10). */
  filter?: unknown;
  setPresence?: "offline" | "online" | "unavailable";
}

/** A send/put result: the event id Synapse assigned. */
export interface SendResult {
  eventId: string;
}

export class MatrixClientError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retriable: boolean,
  ) {
    super(message);
    this.name = "MatrixClientError";
  }
}

/** The CS-API seam the relay depends on. */
export interface MatrixClientPort {
  /** Verify the token and return the authenticated MXID. */
  whoami(): Promise<{ userId: string }>;
  /** The rooms the bot is currently joined to. */
  getJoinedRooms(): Promise<string[]>;
  sync(opts?: SyncOptions): Promise<SyncResponse>;
  getJoinedMembers(roomId: string): Promise<RoomMemberState[]>;
  getProfileDisplayName(mxid: string): Promise<string | null>;
  /** Fetch a single event by id (used by the retry queue to re-derive a body). */
  getRoomEvent(roomId: string, eventId: string): Promise<MatrixEvent | null>;
  getStateEvent(
    roomId: string,
    type: string,
    stateKey: string,
  ): Promise<Record<string, unknown> | null>;
  /** Transactional event send (idempotent on `txnId`). */
  sendEvent(
    roomId: string,
    type: string,
    content: Record<string, unknown>,
    txnId: string,
  ): Promise<SendResult>;
  sendStateEvent(
    roomId: string,
    type: string,
    stateKey: string,
    content: Record<string, unknown>,
  ): Promise<SendResult>;
}

/** Production `fetch`-backed CS client. */
export class HttpMatrixClient implements MatrixClientPort {
  private readonly base: string;

  constructor(
    private readonly homeserverUrl: string,
    private readonly accessToken: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.base = homeserverUrl.replace(/\/+$/, "");
  }

  private url(path: string, query?: Record<string, string | number | undefined>): string {
    const u = new URL(`${this.base}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) u.searchParams.set(k, String(v));
      }
    }
    return u.toString();
  }

  private async request<T>(
    method: string,
    path: string,
    opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.accessToken}`,
    };
    let bodyText: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyText = JSON.stringify(opts.body);
    }
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path, opts.query), {
        method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
      });
    } catch (err) {
      // Network-level failure: retriable.
      throw new MatrixClientError(`${method} ${path} failed: ${String(err)}`, null, true);
    }
    const text = await res.text();
    if (!res.ok) {
      const retriable = res.status === 429 || res.status >= 500;
      throw new MatrixClientError(
        `${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`,
        res.status,
        retriable,
      );
    }
    return (text === "" ? {} : JSON.parse(text)) as T;
  }

  async whoami(): Promise<{ userId: string }> {
    const r = await this.request<{ user_id: string }>("GET", "/_matrix/client/v3/account/whoami");
    return { userId: r.user_id };
  }

  async getJoinedRooms(): Promise<string[]> {
    const r = await this.request<{ joined_rooms: string[] }>(
      "GET",
      "/_matrix/client/v3/joined_rooms",
    );
    return r.joined_rooms ?? [];
  }

  async sync(opts: SyncOptions = {}): Promise<SyncResponse> {
    const query: Record<string, string | number | undefined> = {
      timeout: opts.timeoutMs,
    };
    if (opts.since !== undefined) query.since = opts.since;
    if (opts.setPresence !== undefined) query.set_presence = opts.setPresence;
    if (opts.filter !== undefined) {
      query.filter = typeof opts.filter === "string" ? opts.filter : JSON.stringify(opts.filter);
    }
    return this.request<SyncResponse>("GET", "/_matrix/client/v3/sync", { query });
  }

  async getJoinedMembers(roomId: string): Promise<RoomMemberState[]> {
    const r = await this.request<{
      chunk: Array<{ type: string; state_key: string; content: { displayname?: string } }>;
    }>("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/members`, {
      query: { membership: "join" },
    });
    return (r.chunk ?? []).map((m) => ({
      mxid: m.state_key,
      displayName: typeof m.content?.displayname === "string" ? m.content.displayname : null,
    }));
  }

  async getProfileDisplayName(mxid: string): Promise<string | null> {
    try {
      const r = await this.request<{ displayname?: string }>(
        "GET",
        `/_matrix/client/v3/profile/${encodeURIComponent(mxid)}/displayname`,
      );
      return typeof r.displayname === "string" ? r.displayname : null;
    } catch (err) {
      // A 404 (no profile) is not fatal — degrade to null.
      if (err instanceof MatrixClientError && err.status === 404) return null;
      throw err;
    }
  }

  async getRoomEvent(roomId: string, eventId: string): Promise<MatrixEvent | null> {
    try {
      return await this.request<MatrixEvent>(
        "GET",
        `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`,
      );
    } catch (err) {
      if (err instanceof MatrixClientError && err.status === 404) return null;
      throw err;
    }
  }

  async getStateEvent(
    roomId: string,
    type: string,
    stateKey: string,
  ): Promise<Record<string, unknown> | null> {
    try {
      return await this.request<Record<string, unknown>>(
        "GET",
        `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(type)}/${encodeURIComponent(stateKey)}`,
      );
    } catch (err) {
      if (err instanceof MatrixClientError && err.status === 404) return null;
      throw err;
    }
  }

  async sendEvent(
    roomId: string,
    type: string,
    content: Record<string, unknown>,
    txnId: string,
  ): Promise<SendResult> {
    const r = await this.request<{ event_id: string }>(
      "PUT",
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${encodeURIComponent(type)}/${encodeURIComponent(txnId)}`,
      { body: content },
    );
    return { eventId: r.event_id };
  }

  async sendStateEvent(
    roomId: string,
    type: string,
    stateKey: string,
    content: Record<string, unknown>,
  ): Promise<SendResult> {
    const r = await this.request<{ event_id: string }>(
      "PUT",
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(type)}/${encodeURIComponent(stateKey)}`,
      { body: content },
    );
    return { eventId: r.event_id };
  }
}
