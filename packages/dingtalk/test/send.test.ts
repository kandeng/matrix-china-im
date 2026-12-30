import { describe, it, expect } from "vitest";
import { sendMessageDingtalk } from "../src/send.js";
import type { TokenManager } from "../src/token.js";
import {
  makeFakeFetch,
  jsonResponse,
  textResponse,
  parseJsonBody,
} from "./helpers/fake-fetch.js";

const stubTokens: TokenManager = {
  getAccessToken: async () => "tok",
  clear: () => undefined,
  isCached: () => false,
};
const CREDS = { clientId: "app", clientSecret: "sec" };

describe("sendMessageDingtalk", () => {
  it("rejects missing credentials before any network call", async () => {
    const fake = makeFakeFetch(() => jsonResponse(200, {}));
    await expect(
      sendMessageDingtalk(
        { creds: { clientId: "", clientSecret: "" }, to: "u", chatType: "direct", text: "hi" },
        { tokens: stubTokens, fetchFn: fake.fetchFn },
      ),
    ).rejects.toThrow(/credentials not configured/);
    expect(fake.calls).toHaveLength(0);
  });

  it("sends a direct message with the access-token header", async () => {
    const fake = makeFakeFetch((url) =>
      url.includes("batchSend")
        ? jsonResponse(200, { processQueryKey: "pq" })
        : jsonResponse(404, {}),
    );
    const res = await sendMessageDingtalk(
      { creds: CREDS, to: "u1", chatType: "direct", text: "hello" },
      { tokens: stubTokens, fetchFn: fake.fetchFn, now: () => 99 },
    );
    expect(res).toEqual({ messageId: "pq", conversationId: "u1" });
    expect(fake.calls[0].headers["x-acs-dingtalk-access-token"]).toBe("tok");
    const body = parseJsonBody(fake.calls[0]) as Record<string, unknown>;
    expect(body.robotCode).toBe("app");
    expect(body.userIds).toEqual(["u1"]);
  });

  it("falls back to a deterministic messageId when none is returned", async () => {
    const fake = makeFakeFetch(() => jsonResponse(200, {}));
    const res = await sendMessageDingtalk(
      { creds: CREDS, to: "u1", chatType: "direct", text: "hi" },
      { tokens: stubTokens, fetchFn: fake.fetchFn, now: () => 123 },
    );
    expect(res.messageId).toBe("dm_123");
  });

  it("uses the group endpoint and gm_ fallback for groups", async () => {
    const fake = makeFakeFetch((url) =>
      url.includes("groupMessages/send")
        ? jsonResponse(200, {})
        : jsonResponse(404, {}),
    );
    const res = await sendMessageDingtalk(
      { creds: CREDS, to: "cid1", chatType: "group", text: "hi" },
      { tokens: stubTokens, fetchFn: fake.fetchFn, now: () => 5 },
    );
    expect(res.messageId).toBe("gm_5");
    const body = parseJsonBody(fake.calls[0]) as Record<string, unknown>;
    expect(body.openConversationId).toBe("cid1");
    expect(body.userIds).toBeUndefined();
  });

  it("throws when the recipient is in invalidStaffIdList", async () => {
    const fake = makeFakeFetch(() =>
      jsonResponse(200, { invalidStaffIdList: ["u1"] }),
    );
    await expect(
      sendMessageDingtalk(
        { creds: CREDS, to: "u1", chatType: "direct", text: "hi" },
        { tokens: stubTokens, fetchFn: fake.fetchFn },
      ),
    ).rejects.toThrow(/rejected recipient/);
  });

  it("throws on an HTTP error, including the status", async () => {
    const fake = makeFakeFetch(() => textResponse(500, "boom"));
    await expect(
      sendMessageDingtalk(
        { creds: CREDS, to: "u1", chatType: "direct", text: "hi" },
        { tokens: stubTokens, fetchFn: fake.fetchFn },
      ),
    ).rejects.toThrow(/HTTP 500/);
  });
});
