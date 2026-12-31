import { describe, it, expect } from "vitest";
import { ControlRoomDispatcher } from "../src/matrix/control-room-runtime.js";
import { FakeMatrixClient } from "../src/matrix/client.js";
import {
  processTransaction,
  TxnDeduper,
  AppserviceRunner,
  type ControlRoomSink,
  type MatrixEvent,
  type OutboundHandler,
  type ReceiverConfig,
} from "../src/matrix/appservice.js";
import { createBridgeRuntime } from "../src/matrix/runtime.js";
import { MemoryMappingStore } from "../src/memory-store.js";
import { BridgeMetrics, createBridgeRegistry } from "../src/metrics.js";
import { computeHealth } from "../src/health.js";
import type { ControlRoomAuthz } from "../src/control-room.js";
import type { PortalRow } from "../src/store.js";
import type {
  AdapterCapabilities,
  AdapterStatus,
  InboundMessage,
  OutboundMessage,
  Platform,
  RemoteAdapter,
  SendResult,
} from "../src/types.js";

const CONTROL_ROOM = "!control:localhost";
const OP = "@op:localhost";
const EVIL = "@evil:localhost";
const BOT = "@matrix-china-wecom:localhost";
const AUTHZ: ControlRoomAuthz = {
  controlRoomIds: [CONTROL_ROOM],
  admins: [OP],
  minPlWrite: 50,
  minPlDestructive: 100,
};

function okHealth() {
  return computeHealth({
    synapse: true,
    nowMs: 0,
    stallThresholdMs: 60_000,
    adapters: { wecom: { connected: true, accounts: 1 } },
  });
}

function recvCfg(): ReceiverConfig {
  return { hsToken: "hs-secret", platform: "wecom", homeserver: "localhost" };
}

function cmdEvent(text: string, sender = OP, roomId = CONTROL_ROOM): MatrixEvent {
  return {
    eventId: `$${text.replace(/\W/g, "")}`,
    type: "m.room.message",
    roomId,
    sender,
    content: { msgtype: "m.text", body: text },
  };
}

class RecordingHandler implements OutboundHandler {
  readonly recorded: string[] = [];
  handle(_portal: PortalRow, event: MatrixEvent): void {
    this.recorded.push(event.eventId);
  }
}

class RecordingSink implements ControlRoomSink {
  readonly submitted: MatrixEvent[] = [];
  constructor(private readonly rooms: string[]) {}
  isControlRoom(roomId: string): boolean {
    return this.rooms.includes(roomId);
  }
  submit(event: MatrixEvent): void {
    this.submitted.push(event);
  }
  async settle(): Promise<void> {}
}

const CAPS: AdapterCapabilities = {
  group: true,
  media: true,
  replies: true,
  cards: false,
  maxMediaBytes: 25 * 1024 * 1024,
  transport: "websocket",
};

/** Minimal always-connected adapter (the control-room path never sends remotely). */
class FakeAdapter implements RemoteAdapter {
  readonly platform: Platform = "wecom";
  readonly capabilities: AdapterCapabilities = CAPS;
  started = false;
  async start(): Promise<void> {
    this.started = true;
  }
  async stop(): Promise<void> {
    this.started = false;
  }
  on(_event: "message", _handler: (m: InboundMessage) => void): void;
  on(_event: "status", _handler: (s: AdapterStatus) => void): void;
  on(): void {}
  async send(_out: OutboundMessage): Promise<SendResult> {
    return { ok: true, retriable: false, remoteMessageId: "r1" };
  }
  getStatus(): AdapterStatus {
    return { connected: true, accounts: 1 };
  }
}

describe("ControlRoomDispatcher (G.3 / I.11, M6)", () => {
  function makeDispatcher(opts: {
    rooms?: string[];
    login?: (platform: string) => { msgtype: "m.notice"; body: string };
  } = {}) {
    const client = new FakeMatrixClient().withPowerLevels(CONTROL_ROOM, {
      usersDefault: 0,
      users: { [OP]: 100, [EVIL]: 100 },
    });
    const metrics = new BridgeMetrics(createBridgeRegistry(), "wecom");
    const logs: string[] = [];
    const authz: ControlRoomAuthz = { ...AUTHZ, controlRoomIds: opts.rooms ?? AUTHZ.controlRoomIds };
    const dispatcher = new ControlRoomDispatcher({
      client,
      botUserId: BOT,
      authz,
      getHealth: okHealth,
      listPortals: () => [],
      retryFailed: () => 3,
      metrics,
      log: (m) => logs.push(m),
      ...(opts.login ? { login: opts.login } : {}),
    });
    return { client, metrics, logs, dispatcher };
  }

  it("an authorized !status posts an m.notice back as the AS bot (NOTICE-1)", async () => {
    const { client, dispatcher } = makeDispatcher();
    dispatcher.submit(cmdEvent("!status"));
    await dispatcher.settle();
    expect(client.calls().some((c) => c.kind === "getPowerLevels")).toBe(true);
    const send = client.calls().find((c) => c.kind === "sendEvent");
    expect(send).toMatchObject({ roomId: CONTROL_ROOM, sender: BOT, eventType: "m.room.message" });
    const content = (send as { content: Record<string, unknown> }).content;
    expect(content.msgtype).toBe("m.notice");
    expect(String(content.body)).toContain("status");
  });

  it("a high-PL sender NOT on the allowlist is rejected, logged, counted, and has no effect", async () => {
    const { client, metrics, logs, dispatcher } = makeDispatcher();
    dispatcher.submit(cmdEvent("!retry-failed", EVIL));
    await dispatcher.settle();
    const send = client.calls().find((c) => c.kind === "sendEvent");
    const content = (send as { content: Record<string, unknown> }).content;
    expect(content.msgtype).toBe("m.notice");
    expect(String(content.body)).toContain("Unauthorized");
    // The refused command's real effect (retryFailed → 3) must NOT be reported.
    expect(String(content.body)).not.toContain("3");
    expect(
      metrics.registry().get("matrix_china_control_room_unauthorized_total", {
        platform: "wecom",
        reason: "not_allowlisted",
      }),
    ).toBe(1);
    expect(logs.some((l) => l.includes("unauthorized control command rejected"))).toBe(true);
  });

  it("ignores non-command chatter (no reply, no loop)", async () => {
    const { client, dispatcher } = makeDispatcher();
    dispatcher.submit(cmdEvent("hello everyone"));
    await dispatcher.settle();
    expect(client.calls().filter((c) => c.kind === "sendEvent")).toHaveLength(0);
  });

  it("routes !<platform> login through the injected login handler", async () => {
    const { client, dispatcher } = makeDispatcher({
      login: (platform) => ({ msgtype: "m.notice", body: `login:${platform}` }),
    });
    dispatcher.submit(cmdEvent("!wecom login"));
    await dispatcher.settle();
    const send = client.calls().find((c) => c.kind === "sendEvent");
    expect((send as { content: Record<string, unknown> }).content.body).toBe("login:wecom");
  });

  it("addControlRoom extends the effective authz to a freshly-provisioned room", async () => {
    const { client, dispatcher } = makeDispatcher({ rooms: [] });
    expect(dispatcher.isControlRoom(CONTROL_ROOM)).toBe(false);
    dispatcher.addControlRoom(CONTROL_ROOM);
    expect(dispatcher.isControlRoom(CONTROL_ROOM)).toBe(true);
    expect(dispatcher.controlRoomIds()).toContain(CONTROL_ROOM);
    dispatcher.submit(cmdEvent("!status"));
    await dispatcher.settle();
    // Now authorized: the provisioned room is honored without mutating authz.
    expect(client.calls().some((c) => c.kind === "sendEvent")).toBe(true);
  });
});

describe("processTransaction control-room routing (M6)", () => {
  it("admits a control-room event to the sink and never forwards it to a portal handler", () => {
    const store = new MemoryMappingStore();
    const handler = new RecordingHandler();
    const sink = new RecordingSink([CONTROL_ROOM]);
    const report = processTransaction(
      recvCfg(),
      "t1",
      "hs-secret",
      { events: [cmdEvent("!status"), cmdEvent("hi", OP, "!unknown:localhost")] },
      store,
      new TxnDeduper(16),
      handler,
      sink,
    );
    // The control-room command is admitted; the unbridged room is skipped.
    expect(report.admitted).toBe(1);
    expect(sink.submitted).toHaveLength(1);
    expect(sink.submitted[0].roomId).toBe(CONTROL_ROOM);
    expect(handler.recorded).toHaveLength(0);
    store.close();
  });
});

describe("AppserviceRunner /health + /metrics routes (I.1 / I.6, M6)", () => {
  it("serves GET /health (200) and GET /metrics (Prometheus text) on the loopback listener", async () => {
    const runner = new AppserviceRunner({
      cfg: recvCfg(),
      store: new MemoryMappingStore(),
      handler: new RecordingHandler(),
      dedupCap: 16,
      health: () => okHealth(),
      metrics: () => 'matrix_china_connected{platform="wecom"} 1\n',
    });
    const port = await runner.start(0);
    try {
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);
      expect((await health.json()).status).toBe("ok");

      const metrics = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(metrics.status).toBe(200);
      expect(metrics.headers.get("content-type")).toContain("text/plain");
      expect(await metrics.text()).toContain("matrix_china_connected");
    } finally {
      await runner.stop();
    }
  });

  it("GET /health reflects a degraded report as 503", async () => {
    const runner = new AppserviceRunner({
      cfg: recvCfg(),
      store: new MemoryMappingStore(),
      handler: new RecordingHandler(),
      dedupCap: 16,
      health: () => computeHealth({ synapse: false, nowMs: 0, stallThresholdMs: 60_000, adapters: {} }),
    });
    const port = await runner.start(0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(503);
      expect((await res.json()).status).toBe("degraded");
    } finally {
      await runner.stop();
    }
  });

  it("GET /health and /metrics 404 when no provider is configured", async () => {
    const runner = new AppserviceRunner({
      cfg: recvCfg(),
      store: new MemoryMappingStore(),
      handler: new RecordingHandler(),
      dedupCap: 16,
    });
    const port = await runner.start(0);
    try {
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/metrics`)).status).toBe(404);
    } finally {
      await runner.stop();
    }
  });
});

describe("BridgeRuntime M6 wiring (end-to-end, offline)", () => {
  it("dispatches an authorized control command and exposes health + metrics", async () => {
    const store = new MemoryMappingStore();
    const client = new FakeMatrixClient().withPowerLevels(CONTROL_ROOM, {
      usersDefault: 0,
      users: { [OP]: 100 },
    });
    const runtime = createBridgeRuntime({
      adapter: new FakeAdapter(),
      client,
      store,
      receiver: recvCfg(),
      now: () => 0,
      rng: () => 0.5,
      metrics: createBridgeRegistry(),
      controlRoom: { authz: AUTHZ, botUserId: BOT },
    });
    expect(runtime.controlRoom).toBeDefined();
    expect(runtime.metrics).toBeDefined();

    const report = runtime.runner.process("txn-c1", "hs-secret", { events: [cmdEvent("!status")] });
    expect(report.admitted).toBe(1);
    await runtime.tick();

    const send = client.calls().find((c) => c.kind === "sendEvent");
    expect(send).toMatchObject({ roomId: CONTROL_ROOM, sender: BOT });
    expect((send as { content: Record<string, unknown> }).content.msgtype).toBe("m.notice");

    // tick() refreshed the connection gauge; health folds the connected adapter.
    expect(runtime.health().status).toBe("ok");
    expect(runtime.metricsText()).toContain("matrix_china_connected");
    store.close();
  });
});
