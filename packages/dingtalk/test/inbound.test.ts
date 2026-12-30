import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  parseDingtalkMessage,
  rawToInbound,
  resolveMentionedBot,
  resolveSenderId,
} from "../src/inbound.js";
import { describeInboundMedia } from "../src/inbound-media.js";
import type { DingtalkRawMessage } from "../src/types.js";

const FIX = "test/fixtures/dingtalk-inbound";

interface FixtureCase {
  id: string;
  rules: string[];
  receivedAt: number;
  raw: DingtalkRawMessage;
  expected: { inbound: Record<string, unknown>; media: unknown[] };
}

function loadCases(): FixtureCase[] {
  return readdirSync(FIX)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .flatMap(
      (f) => JSON.parse(readFileSync(join(FIX, f), "utf8")) as FixtureCase[],
    );
}

const cases = loadCases();

describe("inbound fixtures (AMSS-tagged)", () => {
  it("loaded recorded cases", () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  for (const c of cases) {
    it(`${c.id}  [${c.rules.join(", ")}]`, () => {
      const msg = rawToInbound(c.raw, { receivedAt: c.receivedAt });
      expect(msg).toEqual(c.expected.inbound);
      expect(describeInboundMedia(c.raw)).toEqual(c.expected.media);
    });
  }
});

describe("resolveSenderId precedence", () => {
  const base = {
    senderNick: "n",
    conversationType: "1" as const,
    conversationId: "c",
    msgtype: "text",
  };

  it("prefers staffId over all others", () => {
    expect(
      resolveSenderId({
        ...base,
        senderId: "a",
        senderUserid: "b",
        senderUserId: "c",
        senderStaffId: "d",
      }),
    ).toBe("d");
  });

  it("falls back userId > userid > senderId", () => {
    expect(resolveSenderId({ ...base, senderId: "a", senderUserid: "b", senderUserId: "c" })).toBe("c");
    expect(resolveSenderId({ ...base, senderId: "a", senderUserid: "b" })).toBe("b");
    expect(resolveSenderId({ ...base, senderId: "a" })).toBe("a");
  });
});

describe("resolveMentionedBot", () => {
  const base = {
    senderId: "a",
    senderNick: "n",
    conversationType: "2" as const,
    conversationId: "c",
    msgtype: "text",
  };
  it("is false when atUsers is absent or empty", () => {
    expect(resolveMentionedBot({ ...base })).toBe(false);
    expect(resolveMentionedBot({ ...base, atUsers: [] })).toBe(false);
  });
  it("is true when any user is @-mentioned", () => {
    expect(resolveMentionedBot({ ...base, atUsers: [{ dingtalkId: "bot" }] })).toBe(true);
  });
});

describe("parseDingtalkMessage", () => {
  it("derives chatType and a deterministic fallback message id", () => {
    const ctx = parseDingtalkMessage(
      {
        senderId: "a",
        senderNick: "n",
        conversationType: "2",
        conversationId: "cid",
        msgtype: "text",
        text: { content: " hi " },
      },
      { receivedAt: 42 },
    );
    expect(ctx.chatType).toBe("group");
    expect(ctx.messageId).toBe("cid_42");
    expect(ctx.content).toBe("hi");
    expect(ctx.contentType).toBe("text");
    expect(ctx.mentionedBot).toBe(false);
  });

  it("prefers the stream message id when present", () => {
    const ctx = parseDingtalkMessage(
      {
        senderId: "a",
        senderNick: "n",
        conversationType: "1",
        conversationId: "cid",
        msgtype: "text",
        text: { content: "hi" },
        streamMessageId: "sid-1",
      },
      { receivedAt: 42 },
    );
    expect(ctx.messageId).toBe("sid-1");
    expect(ctx.chatType).toBe("direct");
  });
});
