import { describe, it, expect } from "vitest";
import {
  errorToSendResult,
  createMatrixSender,
  OutboundDispatcher,
  type MatrixSendPayload,
} from "../src/matrix/outbound.js";
import { FakeMatrixClient, MatrixError } from "../src/matrix/client.js";
import { MemoryMappingStore } from "../src/memory-store.js";

/** A FakeMatrixClient whose sendEvent fails `failTimes` before succeeding. */
class FlakyClient extends FakeMatrixClient {
  attempts = 0;
  constructor(private readonly failTimes: number) {
    super();
  }
  async sendEvent(
    roomId: string,
    sender: string,
    eventType: string,
    content: Record<string, unknown>,
  ): Promise<string> {
    this.attempts += 1;
    if (this.attempts <= this.failTimes) throw MatrixError.http(500, "boom");
    return super.sendEvent(roomId, sender, eventType, content);
  }
}

const payload: MatrixSendPayload = {
  roomId: "!r:localhost",
  sender: "@wx_bob:localhost",
  eventType: "m.room.message",
  content: { msgtype: "m.text", body: "hi" },
};

describe("errorToSendResult classification", () => {
  it("429 and 5xx are retriable", () => {
    expect(errorToSendResult(MatrixError.http(429, "rl"))).toMatchObject({ ok: false, retriable: true });
    expect(errorToSendResult(MatrixError.http(503, "down"))).toMatchObject({ ok: false, retriable: true });
  });
  it("other 4xx are terminal", () => {
    expect(errorToSendResult(MatrixError.http(403, "forbidden"))).toMatchObject({
      ok: false,
      retriable: false,
      errorCode: "M_HTTP_403",
    });
  });
  it("not_found is terminal; media/other are transient", () => {
    expect(errorToSendResult(MatrixError.notFound("x"))).toMatchObject({ retriable: false, errorCode: "M_NOT_FOUND" });
    expect(errorToSendResult(MatrixError.media("x"))).toMatchObject({ retriable: true, errorCode: "M_MEDIA" });
    expect(errorToSendResult(MatrixError.other("x"))).toMatchObject({ retriable: true, errorCode: "M_TRANSIENT" });
  });
  it("an unknown error is transient", () => {
    expect(errorToSendResult(new Error("net"))).toMatchObject({ retriable: true, errorCode: "M_UNKNOWN" });
  });
});

describe("createMatrixSender", () => {
  it("sends a timeline event and reports ok with the event id", async () => {
    const sender = createMatrixSender(new FakeMatrixClient());
    const res = await sender(payload);
    expect(res).toMatchObject({ ok: true, retriable: false, remoteMessageId: "$evt1" });
  });

  it("sends a state event when stateKey is present", async () => {
    const client = new FakeMatrixClient();
    const sender = createMatrixSender(client);
    const res = await sender({ ...payload, stateKey: "" });
    expect(res.ok).toBe(true);
    expect(client.calls().map((c) => c.kind)).toEqual(["sendStateEvent"]);
  });

  it("maps a thrown MatrixError onto a retriable result", async () => {
    const sender = createMatrixSender(new FlakyClient(1));
    const res = await sender(payload);
    expect(res).toMatchObject({ ok: false, retriable: true, errorCode: "M_HTTP_500" });
  });
});

describe("OutboundDispatcher (retry/backoff/breaker over the FIFO outbox)", () => {
  it("retries a retriable failure after backoff, then succeeds", async () => {
    const store = new MemoryMappingStore();
    let now = 0;
    const client = new FlakyClient(1);
    const dispatcher = new OutboundDispatcher(
      store,
      createMatrixSender(client),
      undefined,
      () => now,
      () => 0.5,
    );
    dispatcher.enqueue("wechat_personal", "12345@chatroom", payload);

    await dispatcher.drain(); // attempt 1 → 500, retriable, rescheduled
    expect(client.attempts).toBe(1);
    expect(store.outboxDue(now, 10)).toHaveLength(0); // not due until backoff elapses

    now = 100_000; // past the backoff window
    await dispatcher.drain(); // attempt 2 → success, row removed
    expect(client.attempts).toBe(2);
    expect(store.outboxDue(now, 10)).toHaveLength(0);
  });

  it("drains FIFO per conversation on the happy path", async () => {
    const store = new MemoryMappingStore();
    const client = new FakeMatrixClient();
    const dispatcher = new OutboundDispatcher(
      store,
      createMatrixSender(client),
      undefined,
      () => 0,
      () => 0.5,
    );
    dispatcher.enqueue("wechat_personal", "c1", { ...payload, content: { body: "a" } });
    dispatcher.enqueue("wechat_personal", "c1", { ...payload, content: { body: "b" } });
    await dispatcher.drain();
    const sent = client.calls().filter((c) => c.kind === "sendEvent");
    expect(sent).toHaveLength(2);
  });
});
