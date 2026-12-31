import { describe, it, expect } from "vitest";
import {
  FakeMatrixClient,
  AppserviceMatrixClient,
  MatrixError,
  normalizeMembership,
  toMatrixError,
  parsePowerLevels,
  powerLevelFor,
  type IntentLike,
  type BotMatrixClientLike,
  type Call,
} from "../src/matrix/client.js";
import { buildPortalCreationRequest, DEFAULT_PORTAL_CONFIG, type CreateRoomRequest } from "../src/provisioning.js";

function sampleRoom(): CreateRoomRequest {
  return buildPortalCreationRequest(
    {
      platform: "wechat_personal",
      remoteConversationId: "12345@chatroom",
      conversationName: "Friends",
      isGroup: true,
    },
    DEFAULT_PORTAL_CONFIG,
  );
}

describe("FakeMatrixClient", () => {
  it("records calls and returns canned values", async () => {
    const fake = new FakeMatrixClient()
      .withRoomId("!portal:localhost")
      .withProfileName("@alice:localhost", "Alice")
      .withMemberName("!portal:localhost", "@bob:localhost", "Bobby")
      .withMembers("!portal:localhost", [{ userId: "@bob:localhost", membership: "join" }])
      .withMedia("mxc://localhost/x", new Uint8Array([1, 2, 3]));

    expect(await fake.createRoom(sampleRoom())).toBe("!portal:localhost");
    expect(await fake.sendEvent("!portal:localhost", "@wx_bob:localhost", "m.room.message", { body: "hi" })).toBe(
      "$evt1",
    );
    expect(
      await fake.sendStateEvent("!portal:localhost", "@wx_bob:localhost", "im.matrix_china.portal", "", { a: 1 }),
    ).toBe("$state2");
    expect(await fake.getDisplayName("@alice:localhost")).toBe("Alice");
    expect(await fake.getRoomMemberDisplayName("!portal:localhost", "@bob:localhost")).toBe("Bobby");
    expect(await fake.getMembers("!portal:localhost")).toEqual([{ userId: "@bob:localhost", membership: "join" }]);
    expect(await fake.downloadMedia("mxc://localhost/x")).toEqual(new Uint8Array([1, 2, 3]));
    const mxc = await fake.uploadMedia("@wx_bob:localhost", "image/png", new Uint8Array([9, 9]));
    expect(mxc.startsWith("mxc://localhost/fake")).toBe(true);

    const kinds = fake.calls().map((c: Call) => c.kind);
    expect(kinds).toEqual([
      "createRoom",
      "sendEvent",
      "sendStateEvent",
      "getDisplayName",
      "getRoomMemberDisplayName",
      "getMembers",
      "downloadMedia",
      "uploadMedia",
    ]);
  });

  it("download of unknown media is not_found", async () => {
    const fake = new FakeMatrixClient();
    await expect(fake.downloadMedia("mxc://localhost/missing")).rejects.toBeInstanceOf(MatrixError);
  });
});

describe("error mapping", () => {
  it("normalizeMembership keeps the four states, drops the rest", () => {
    expect(normalizeMembership("join")).toBe("join");
    expect(normalizeMembership("ban")).toBe("ban");
    expect(normalizeMembership("knock")).toBeNull();
  });

  it("toMatrixError maps a bot-sdk statusCode onto an http error", () => {
    const err = toMatrixError({ statusCode: 403, message: "Forbidden" });
    expect(err.kind).toBe("http");
    expect(err.status).toBe(403);
  });

  it("toMatrixError passes through a MatrixError", () => {
    const original = MatrixError.notFound("x");
    expect(toMatrixError(original)).toBe(original);
  });
});

/** A structural stub intent (no masb loaded) that records every call. */
class StubIntent implements IntentLike {
  constructor(
    readonly userId: string,
    readonly matrixClient: BotMatrixClientLike,
    private readonly log: string[],
    private readonly failRegister = false,
  ) {}
  async ensureRegistered(): Promise<unknown> {
    this.log.push(`ensureRegistered:${this.userId}`);
    if (this.failRegister) throw { statusCode: 400, message: "M_USER_IN_USE" };
    return undefined;
  }
  async createRoom(opts: { options?: Record<string, unknown> }): Promise<{ room_id: string }> {
    this.log.push(`createRoom:${JSON.stringify(opts.options?.name ?? null)}`);
    return { room_id: "!new:localhost" };
  }
  async sendEvent(roomId: string, type: string): Promise<{ event_id: string }> {
    this.log.push(`sendEvent:${this.userId}:${roomId}:${type}`);
    return { event_id: `$live-${this.log.length}` };
  }
  async sendStateEvent(roomId: string, type: string, skey: string): Promise<{ event_id: string }> {
    this.log.push(`sendStateEvent:${this.userId}:${roomId}:${type}:${skey}`);
    return { event_id: `$state-${this.log.length}` };
  }
  async invite(roomId: string, target: string): Promise<unknown> {
    this.log.push(`invite:${roomId}:${target}`);
    return undefined;
  }
  async setDisplayName(name: string): Promise<unknown> {
    this.log.push(`setDisplayName:${this.userId}:${name}`);
    return undefined;
  }
  async setAvatarUrl(url: string): Promise<unknown> {
    this.log.push(`setAvatarUrl:${this.userId}:${url}`);
    return undefined;
  }
}

class StubBotClient implements BotMatrixClientLike {
  constructor(
    private readonly profiles: Record<string, { displayname?: string }>,
    private readonly members: Array<{ membershipFor: string; membership: string; content?: { display_name?: string } }>,
    private readonly media: Record<string, Uint8Array>,
    private readonly state: Record<string, Record<string, unknown>> = {},
  ) {}
  async getUserProfile(userId: string): Promise<{ displayname?: string }> {
    if (!(userId in this.profiles)) throw { statusCode: 404, message: "M_NOT_FOUND" };
    return this.profiles[userId];
  }
  async getRoomMembers(): Promise<Array<{ membershipFor: string; membership: string; content?: { display_name?: string } }>> {
    return this.members;
  }
  async getRoomStateEvent(roomId: string, type: string, stateKey: string): Promise<Record<string, unknown>> {
    const content = this.state[`${roomId}|${type}|${stateKey}`];
    if (!content) throw { statusCode: 404, message: "M_NOT_FOUND" };
    return content;
  }
  async uploadContent(data: Uint8Array, contentType?: string): Promise<string> {
    return `mxc://localhost/up-${contentType ?? "x"}-${data.length}`;
  }
  async downloadContent(mxcUrl: string): Promise<{ data: Uint8Array; contentType: string }> {
    if (!(mxcUrl in this.media)) throw { statusCode: 404, message: "M_NOT_FOUND" };
    return { data: this.media[mxcUrl], contentType: "application/octet-stream" };
  }
}

function makeClient(
  botClient: BotMatrixClientLike,
  log: string[],
  opts: { failRegister?: boolean } = {},
): AppserviceMatrixClient {
  return new AppserviceMatrixClient({
    homeserver: "localhost",
    botUserId: "@matrix-china-wechat:localhost",
    intents: (userId: string) => new StubIntent(userId, botClient, log, opts.failRegister ?? false),
  });
}

describe("AppserviceMatrixClient (over a structural intent stub)", () => {
  it("creates a room as the AS bot and returns the room_id", async () => {
    const log: string[] = [];
    const client = makeClient(new StubBotClient({}, [], {}), log);
    const roomId = await client.createRoom(sampleRoom());
    expect(roomId).toBe("!new:localhost");
    expect(log[0]).toBe('createRoom:"WeChat \u00b7 Friends"');
  });

  it("registers a ghost in its namespace via ensureRegistered", async () => {
    const log: string[] = [];
    const client = makeClient(new StubBotClient({}, [], {}), log);
    await client.registerUser({ type: "m.login.application_service", username: "wx_bob" });
    expect(log).toEqual(["ensureRegistered:@wx_bob:localhost"]);
  });

  it("sends events/state as the given ghost sender", async () => {
    const log: string[] = [];
    const client = makeClient(new StubBotClient({}, [], {}), log);
    const eventId = await client.sendEvent("!r:localhost", "@wx_bob:localhost", "m.room.message", { body: "hi" });
    expect(eventId.startsWith("$live-")).toBe(true);
    const stateId = await client.sendStateEvent("!r:localhost", "@wx_bob:localhost", "im.matrix_china.portal", "", {
      a: 1,
    });
    expect(stateId.startsWith("$state-")).toBe(true);
    expect(log).toEqual([
      "sendEvent:@wx_bob:localhost:!r:localhost:m.room.message",
      "sendStateEvent:@wx_bob:localhost:!r:localhost:im.matrix_china.portal:",
    ]);
  });

  it("sets profile + invites as the right identities", async () => {
    const log: string[] = [];
    const client = makeClient(new StubBotClient({}, [], {}), log);
    await client.setDisplayName("@wx_bob:localhost", "Bob");
    await client.setAvatarUrl("@wx_bob:localhost", "mxc://localhost/a");
    await client.invite("!r:localhost", "@alice:localhost");
    expect(log).toEqual([
      "setDisplayName:@wx_bob:localhost:Bob",
      "setAvatarUrl:@wx_bob:localhost:mxc://localhost/a",
      "invite:!r:localhost:@alice:localhost",
    ]);
  });

  it("reads profiles/members, mapping 404 to null", async () => {
    const log: string[] = [];
    const bot = new StubBotClient(
      { "@alice:localhost": { displayname: "Alice" } },
      [
        { membershipFor: "@alice:localhost", membership: "join", content: { display_name: "Ali" } },
        { membershipFor: "@wx_bob:localhost", membership: "join" },
        { membershipFor: "@ghost:localhost", membership: "knock" },
      ],
      {},
    );
    const client = makeClient(bot, log);
    expect(await client.getDisplayName("@alice:localhost")).toBe("Alice");
    expect(await client.getDisplayName("@nobody:localhost")).toBeNull();
    expect(await client.getRoomMemberDisplayName("!r:localhost", "@alice:localhost")).toBe("Ali");
    expect(await client.getRoomMemberDisplayName("!r:localhost", "@wx_bob:localhost")).toBeNull();
    const members = await client.getMembers("!r:localhost");
    expect(members).toEqual([
      { userId: "@alice:localhost", membership: "join" },
      { userId: "@wx_bob:localhost", membership: "join" },
    ]);
  });

  it("uploads media as the sender and downloads via the bot client", async () => {
    const log: string[] = [];
    const bot = new StubBotClient({}, [], { "mxc://localhost/dl": new Uint8Array([7, 7]) });
    const client = makeClient(bot, log);
    const mxc = await client.uploadMedia("@wx_bob:localhost", "image/png", new Uint8Array([1, 2, 3]));
    expect(mxc).toBe("mxc://localhost/up-image/png-3");
    expect(await client.downloadMedia("mxc://localhost/dl")).toEqual(new Uint8Array([7, 7]));
  });

  it("download of unknown media maps 404 to not_found", async () => {
    const client = makeClient(new StubBotClient({}, [], {}), []);
    await expect(client.downloadMedia("mxc://localhost/missing")).rejects.toMatchObject({ kind: "not_found" });
  });

  it("a 403 invite is swallowed as idempotent", async () => {
    const log: string[] = [];
    const client = makeClient(new StubBotClient({}, [], {}), log);
    // Override invite to throw a 403 by using a custom intent factory.
    const throwing = new AppserviceMatrixClient({
      homeserver: "localhost",
      botUserId: "@bot:localhost",
      intents: (userId: string) =>
        new (class extends StubIntent {
          async invite(): Promise<unknown> {
            throw { statusCode: 403, message: "already invited" };
          }
        })(userId, new StubBotClient({}, [], {}), log),
    });
    await expect(throwing.invite("!r:localhost", "@a:localhost")).resolves.toBeUndefined();
  });

  it("surfaces a register failure as an http MatrixError", async () => {
    const client = makeClient(new StubBotClient({}, [], {}), [], { failRegister: true });
    await expect(
      client.registerUser({ type: "m.login.application_service", username: "wx_bob" }),
    ).rejects.toMatchObject({ kind: "http", status: 400 });
  });

  it("reads power levels from room state (I.11)", async () => {
    const bot = new StubBotClient({}, [], {}, {
      "!r:localhost|m.room.power_levels|": { users_default: 0, users: { "@op:localhost": 100, "@matrix-china-wechat:localhost": 100 } },
    });
    const client = makeClient(bot, []);
    const pl = await client.getPowerLevels("!r:localhost");
    expect(powerLevelFor(pl, "@op:localhost")).toBe(100);
    expect(powerLevelFor(pl, "@rando:localhost")).toBe(0);
  });

  it("maps missing power-levels state to the default (0)", async () => {
    const client = makeClient(new StubBotClient({}, [], {}), []);
    const pl = await client.getPowerLevels("!r:localhost");
    expect(pl).toEqual({ usersDefault: 0, users: {} });
  });
});

describe("power-level helpers", () => {
  it("parsePowerLevels keeps only numeric user levels + the default", () => {
    const pl = parsePowerLevels({ users_default: 50, users: { "@a:x": 100, "@b:x": "nope" }, events: {} });
    expect(pl).toEqual({ usersDefault: 50, users: { "@a:x": 100 } });
  });

  it("powerLevelFor falls back to users_default", () => {
    const pl = { usersDefault: 50, users: { "@a:x": 100 } };
    expect(powerLevelFor(pl, "@a:x")).toBe(100);
    expect(powerLevelFor(pl, "@z:x")).toBe(50);
  });

  it("FakeMatrixClient.withPowerLevels seeds + records the read", async () => {
    const fake = new FakeMatrixClient().withPowerLevels("!r:localhost", { usersDefault: 0, users: { "@op:localhost": 100 } });
    expect(await fake.getPowerLevels("!r:localhost")).toEqual({ usersDefault: 0, users: { "@op:localhost": 100 } });
    expect(await fake.getPowerLevels("!other:localhost")).toEqual({ usersDefault: 0, users: {} });
    expect(fake.calls().map((c: Call) => c.kind)).toEqual(["getPowerLevels", "getPowerLevels"]);
  });
});
