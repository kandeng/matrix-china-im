import { describe, it, expect } from "vitest";
import { createStreamTransport } from "../src/transport.js";
import { makeFakeDWClient } from "./helpers/fake-transport.js";
import type { RobotStreamPayload } from "../src/transport.js";

const CREDS = { clientId: "cid-app", clientSecret: "secret" };

describe("createStreamTransport", () => {
  it("connects and disconnects the underlying client", async () => {
    const client = makeFakeDWClient();
    const t = createStreamTransport({
      creds: CREDS,
      clientFactory: () => client,
    });
    expect(t.isConnected()).toBe(false);
    await t.connect();
    expect(client.connectCalls).toBe(1);
    expect(t.isConnected()).toBe(true);
    t.disconnect();
    expect(client.disconnectCalls).toBe(1);
    expect(t.isConnected()).toBe(false);
  });

  it("normalizes a robot callback into a RobotStreamPayload", async () => {
    const client = makeFakeDWClient();
    const t = createStreamTransport({
      creds: CREDS,
      clientFactory: () => client,
    });
    const got: RobotStreamPayload[] = [];
    t.onRobotMessage((p) => got.push(p));
    await t.connect();

    client.emitRobot("stream-1", JSON.stringify({ msgtype: "text" }));
    expect(got).toHaveLength(1);
    expect(got[0].messageId).toBe("stream-1");
    expect(JSON.parse(got[0].data)).toEqual({ msgtype: "text" });
  });

  it("ACKs via socketCallBackResponse with success:true", () => {
    const client = makeFakeDWClient();
    const t = createStreamTransport({
      creds: CREDS,
      clientFactory: () => client,
    });
    t.ack("stream-9");
    expect(client.acked).toEqual([{ messageId: "stream-9", result: { success: true } }]);
  });

  it("ignores an empty ACK id and survives a throwing client", () => {
    const client = makeFakeDWClient();
    client.socketCallBackResponse = () => {
      throw new Error("socket closed");
    };
    const warnings: string[] = [];
    const t = createStreamTransport({
      creds: CREDS,
      clientFactory: () => client,
      log: {
        debug() {},
        info() {},
        warn(m: string) {
          warnings.push(m);
        },
        error() {},
        child() {
          return t as never;
        },
      } as never,
    });
    t.ack(""); // no-op, must not throw
    t.ack("boom"); // throwing client must be caught + logged
    expect(warnings.some((w) => w.includes("failed to ACK"))).toBe(true);
  });

  it("warns when a robot message arrives before a handler is registered", async () => {
    const client = makeFakeDWClient();
    const warnings: string[] = [];
    const log = {
      debug() {},
      info() {},
      warn(m: string) {
        warnings.push(m);
      },
      error() {},
      child() {
        return log;
      },
    };
    createStreamTransport({
      creds: CREDS,
      clientFactory: () => client,
      log: log as never,
    });
    await client.connect();
    client.emitRobot("early", "{}");
    expect(warnings.some((w) => w.includes("before a handler"))).toBe(true);
  });
});
