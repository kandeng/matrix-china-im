/**
 * Minimal Synapse CS-API + Admin-API helpers for the M5 live smoke.
 *
 * Deliberately dependency-free (Node 24 global `fetch`) and loosely typed (`any`):
 * this file is executed via Node's native TS type-stripping, never compiled by the
 * package tsconfigs, so it stays out of `pnpm -r typecheck`/`build`.
 *
 * Two identities are used:
 *   - the appservice `as_token` (+ `?user_id=` masquerade) for CS reads of a portal
 *     the AS bot created/joined (state, messages, joined_members, profile);
 *   - an optional Synapse ADMIN token for provisioning a real non-ghost tester user,
 *     force-joining it into a portal, minting its access token, and — at teardown —
 *     deactivating ghosts / deleting test rooms.
 */

const JSON_HEADERS = { "content-type": "application/json" };

async function parse(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return text.length > 0 ? JSON.parse(text) : {};
  } catch {
    return { _raw: text };
  }
}

/** A thin wrapper over the Synapse HTTP surface used by the smoke. */
export class Synapse {
  baseUrl: string;
  adminToken: string | null;

  constructor(baseUrl: string, adminToken: string | null) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.adminToken = adminToken;
  }

  private adminHeaders(): Record<string, string> {
    if (!this.adminToken) throw new Error("admin token required for this call");
    return { ...JSON_HEADERS, authorization: `Bearer ${this.adminToken}` };
  }

  // --- liveness -------------------------------------------------------------

  async versions(): Promise<any> {
    const res = await fetch(`${this.baseUrl}/_matrix/client/versions`);
    return { status: res.status, body: await parse(res) };
  }

  // --- admin: user + room lifecycle ----------------------------------------

  /** Create (or reset) a local user with a password; returns the JSON body. */
  async adminCreateUser(mxid: string, password: string): Promise<any> {
    const res = await fetch(
      `${this.baseUrl}/_synapse/admin/v2/users/${encodeURIComponent(mxid)}`,
      {
        method: "PUT",
        headers: this.adminHeaders(),
        body: JSON.stringify({ password, admin: false, deactivated: false }),
      },
    );
    return { status: res.status, body: await parse(res) };
  }

  /** Mint an access token for a local user (admin login-as). */
  async adminLogin(mxid: string): Promise<any> {
    const res = await fetch(
      `${this.baseUrl}/_synapse/admin/v1/users/${encodeURIComponent(mxid)}/login`,
      { method: "POST", headers: this.adminHeaders(), body: JSON.stringify({}) },
    );
    return { status: res.status, body: await parse(res) };
  }

  /** Server-side force-join one or more users into a room. */
  async adminJoin(roomId: string, users: string[]): Promise<any> {
    const res = await fetch(
      `${this.baseUrl}/_synapse/admin/v1/join/${encodeURIComponent(roomId)}`,
      {
        method: "POST",
        headers: this.adminHeaders(),
        body: JSON.stringify({ users }),
      },
    );
    return { status: res.status, body: await parse(res) };
  }

  /**
   * Invite `targetMxid` into a room AS the appservice bot (as_token + `?user_id=`
   * masquerade). This Synapse's admin force-join API requires the *admin* to
   * already be in the room (chicken-and-egg for a freshly created portal), so the
   * smoke instead has the AS bot — which created the portal and holds PL 100 —
   * invite the tester, who then accepts with its own token.
   */
  async inviteAsBot(
    asToken: string,
    botMxid: string,
    roomId: string,
    targetMxid: string,
  ): Promise<any> {
    const q = new URLSearchParams({ user_id: botMxid });
    const res = await fetch(
      `${this.baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite?${q}`,
      {
        method: "POST",
        headers: { ...JSON_HEADERS, authorization: `Bearer ${asToken}` },
        body: JSON.stringify({ user_id: targetMxid }),
      },
    );
    return { status: res.status, body: await parse(res) };
  }

  /** Accept a pending invite (or join a public room) using a user's own token. */
  async joinRoomAs(userToken: string, roomId: string): Promise<any> {
    const res = await fetch(
      `${this.baseUrl}/_matrix/client/v3/join/${encodeURIComponent(roomId)}`,
      {
        method: "POST",
        headers: { ...JSON_HEADERS, authorization: `Bearer ${userToken}` },
        body: JSON.stringify({}),
      },
    );
    return { status: res.status, body: await parse(res) };
  }

  /** Deactivate + erase a user (teardown cleanup). */
  async adminDeactivate(mxid: string): Promise<any> {
    const res = await fetch(
      `${this.baseUrl}/_synapse/admin/v1/deactivate/${encodeURIComponent(mxid)}`,
      {
        method: "POST",
        headers: this.adminHeaders(),
        body: JSON.stringify({ erase: true }),
      },
    );
    return { status: res.status, body: await parse(res) };
  }

  /**
   * Purge-delete a room (teardown cleanup). This Synapse (1.157.x) exposes room
   * deletion as `DELETE /_synapse/admin/v1/rooms/<id>` with a JSON body; the older
   * `POST /_synapse/admin/v{1,2}/rooms/<id>/delete` route is unrecognized (404).
   */
  async adminDeleteRoom(roomId: string): Promise<any> {
    const res = await fetch(
      `${this.baseUrl}/_synapse/admin/v1/rooms/${encodeURIComponent(roomId)}`,
      {
        method: "DELETE",
        headers: this.adminHeaders(),
        body: JSON.stringify({ purge: true, block: false }),
      },
    );
    return { status: res.status, body: await parse(res) };
  }

  // --- client-server reads (AS token + ?user_id= masquerade) ----------------

  /** Full current state of a room, read as the AS bot. */
  async roomState(asToken: string, botMxid: string, roomId: string): Promise<any> {
    const q = new URLSearchParams({ access_token: asToken, user_id: botMxid });
    const res = await fetch(
      `${this.baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state?${q}`,
    );
    return { status: res.status, body: await parse(res) };
  }

  /** Backward page of room messages, read as the AS bot. */
  async roomMessages(
    asToken: string,
    botMxid: string,
    roomId: string,
    limit = 30,
  ): Promise<any> {
    const q = new URLSearchParams({
      access_token: asToken,
      user_id: botMxid,
      dir: "b",
      limit: String(limit),
    });
    const res = await fetch(
      `${this.baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?${q}`,
    );
    return { status: res.status, body: await parse(res) };
  }

  /** Joined members map, read as the AS bot. */
  async joinedMembers(asToken: string, botMxid: string, roomId: string): Promise<any> {
    const q = new URLSearchParams({ access_token: asToken, user_id: botMxid });
    const res = await fetch(
      `${this.baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members?${q}`,
    );
    return { status: res.status, body: await parse(res) };
  }

  /** Public profile display name of a user (no auth needed on Synapse). */
  async profileDisplayName(mxid: string): Promise<any> {
    const res = await fetch(
      `${this.baseUrl}/_matrix/client/v3/profile/${encodeURIComponent(mxid)}/displayname`,
    );
    return { status: res.status, body: await parse(res) };
  }

  // --- client-server writes (tester token) ---------------------------------

  /** Send an event as a real (non-ghost) user using its access token. */
  async sendEventAs(
    token: string,
    roomId: string,
    type: string,
    content: any,
    txnId: string,
  ): Promise<any> {
    const res = await fetch(
      `${this.baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${encodeURIComponent(type)}/${encodeURIComponent(txnId)}`,
      {
        method: "PUT",
        headers: { ...JSON_HEADERS, authorization: `Bearer ${token}` },
        body: JSON.stringify(content),
      },
    );
    return { status: res.status, body: await parse(res) };
  }

  /**
   * Upload media as a real user; tries the legacy `/_matrix/media/v3/upload`
   * then the newer `/_matrix/client/v1/media/upload`. Returns `{status, mxc}`.
   */
  async uploadMediaAs(token: string, bytes: Uint8Array, mime: string): Promise<any> {
    const paths = ["/_matrix/media/v3/upload", "/_matrix/client/v1/media/upload"];
    let last: any = { status: 0, body: {} };
    for (const path of paths) {
      const res = await fetch(`${this.baseUrl}${path}?access_token=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "content-type": mime },
        body: Buffer.from(bytes),
      });
      const body = await parse(res);
      last = { status: res.status, body };
      if (res.status === 200 && body.content_uri) return { status: 200, mxc: body.content_uri };
    }
    return { status: last.status, mxc: null, body: last.body };
  }

  // --- appservice transaction surface (drive a bridge's own runner) ---------

  /**
   * PUT a synthetic appservice transaction to a bridge runner. Returns the HTTP
   * status (200 admitted/duplicate, 403 bad token). Used for the deterministic
   * replay-dedup + bad-token + per-bridge-routing checks.
   */
  async putTransaction(
    port: number,
    hsToken: string,
    txnId: string,
    events: any[],
  ): Promise<number> {
    const q = new URLSearchParams({ access_token: hsToken });
    const res = await fetch(
      `http://127.0.0.1:${port}/_matrix/app/v1/transactions/${encodeURIComponent(txnId)}?${q}`,
      {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ events }),
      },
    );
    await res.text();
    return res.status;
  }

  /** GET a bridge's `/health` (Rust wechat binary). Returns the HTTP status. */
  async bridgeHealth(port: number): Promise<number> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      await res.text();
      return res.status;
    } catch {
      return 0;
    }
  }

  /**
   * GET a bridge's I.6 Tier-2 `/metrics` (Rust wechat binary). Returns the HTTP
   * status, the `content-type` header, and the raw Prometheus exposition text.
   */
  async bridgeMetrics(
    port: number,
  ): Promise<{ status: number; contentType: string; text: string }> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/metrics`);
      const text = await res.text();
      return { status: res.status, contentType: res.headers.get("content-type") ?? "", text };
    } catch {
      return { status: 0, contentType: "", text: "" };
    }
  }

  /** Resolve a room alias to its room id via the public directory API. */
  async directoryRoom(alias: string): Promise<any> {
    const res = await fetch(
      `${this.baseUrl}/_matrix/client/v3/directory/room/${encodeURIComponent(alias)}`,
    );
    return { status: res.status, body: await parse(res) };
  }
}
