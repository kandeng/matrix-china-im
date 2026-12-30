import { describe, it, expect } from "vitest";
import {
  createAICard,
  streamAICard,
  finishAICard,
  AI_CARD_TEMPLATE_ID,
  AICardStatus,
  type AICardInstance,
} from "../src/card.js";
import type { TokenManager } from "../src/token.js";
import { makeFakeFetch, jsonResponse, textResponse, parseJsonBody } from "./helpers/fake-fetch.js";

const stubTokens: TokenManager = {
  getAccessToken: async () => "tok",
  clear: () => undefined,
  isCached: () => false,
};
const CREDS = { clientId: "app", clientSecret: "sec" };
const okAll = () => jsonResponse(200, {});

describe("createAICard", () => {
  it("returns null when credentials are missing", async () => {
    const fake = makeFakeFetch(okAll);
    const card = await createAICard(
      { creds: { clientId: "", clientSecret: "" }, conversationType: "2", conversationId: "c" },
      { tokens: stubTokens, fetchFn: fake.fetchFn },
    );
    expect(card).toBeNull();
    expect(fake.calls).toHaveLength(0);
  });

  it("creates then delivers a group card (IM_GROUP space)", async () => {
    const fake = makeFakeFetch(okAll);
    const card = await createAICard(
      { creds: CREDS, conversationType: "2", conversationId: "cidX" },
      { tokens: stubTokens, fetchFn: fake.fetchFn, now: () => 1 },
    );
    expect(card).not.toBeNull();
    expect(card?.inputingStarted).toBe(false);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0].url).toContain("/v1.0/card/instances");
    const createBody = parseJsonBody(fake.calls[0]) as Record<string, unknown>;
    expect(createBody.cardTemplateId).toBe(AI_CARD_TEMPLATE_ID);
    expect(fake.calls[1].url).toContain("/v1.0/card/instances/deliver");
    const deliverBody = parseJsonBody(fake.calls[1]) as Record<string, unknown>;
    expect(deliverBody.openSpaceId).toBe("dtv1.card//IM_GROUP.cidX");
  });

  it("delivers a direct card to IM_ROBOT using staffId", async () => {
    const fake = makeFakeFetch(okAll);
    const card = await createAICard(
      { creds: CREDS, conversationType: "1", conversationId: "u", senderStaffId: "s1", senderId: "i1" },
      { tokens: stubTokens, fetchFn: fake.fetchFn },
    );
    expect(card).not.toBeNull();
    const deliverBody = parseJsonBody(fake.calls[1]) as Record<string, unknown>;
    expect(deliverBody.openSpaceId).toBe("dtv1.card//IM_ROBOT.s1");
  });

  it("returns null for a direct card with no sender id", async () => {
    const fake = makeFakeFetch(okAll);
    const card = await createAICard(
      { creds: CREDS, conversationType: "1", conversationId: "u" },
      { tokens: stubTokens, fetchFn: fake.fetchFn },
    );
    expect(card).toBeNull();
  });

  it("returns null when the create call fails", async () => {
    const fake = makeFakeFetch(() => textResponse(500, "boom"));
    const card = await createAICard(
      { creds: CREDS, conversationType: "2", conversationId: "c" },
      { tokens: stubTokens, fetchFn: fake.fetchFn },
    );
    expect(card).toBeNull();
  });
});

describe("streamAICard / finishAICard", () => {
  const instance = (): AICardInstance => ({
    cardInstanceId: "card_1",
    accessToken: "tok",
    inputingStarted: false,
  });

  it("flips to INPUTING on the first stream, then streams", async () => {
    const fake = makeFakeFetch(okAll);
    const card = instance();
    await streamAICard(card, "hello", false, { tokens: stubTokens, fetchFn: fake.fetchFn });
    expect(card.inputingStarted).toBe(true);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0].method).toBe("PUT");
    const statusBody = parseJsonBody(fake.calls[0]) as { cardData: { cardParamMap: { flowStatus: string } } };
    expect(statusBody.cardData.cardParamMap.flowStatus).toBe(AICardStatus.INPUTING);
    expect(fake.calls[1].url).toContain("/v1.0/card/streaming");
    const streamBody = parseJsonBody(fake.calls[1]) as Record<string, unknown>;
    expect(streamBody.content).toBe("hello");
    expect(streamBody.isFinalize).toBe(false);
  });

  it("skips the INPUTING flip once started", async () => {
    const fake = makeFakeFetch(okAll);
    const card = instance();
    card.inputingStarted = true;
    await streamAICard(card, "more", false, { tokens: stubTokens, fetchFn: fake.fetchFn });
    expect(fake.calls).toHaveLength(1); // only the streaming PUT
    expect(fake.calls[0].url).toContain("/v1.0/card/streaming");
  });

  it("finalizes the stream then sets FINISHED", async () => {
    const fake = makeFakeFetch(okAll);
    const card = instance();
    card.inputingStarted = true;
    await finishAICard(card, "done", { tokens: stubTokens, fetchFn: fake.fetchFn });
    expect(fake.calls).toHaveLength(2);
    const streamBody = parseJsonBody(fake.calls[0]) as Record<string, unknown>;
    expect(streamBody.isFinalize).toBe(true);
    const finishBody = parseJsonBody(fake.calls[1]) as { cardData: { cardParamMap: { flowStatus: string } } };
    expect(finishBody.cardData.cardParamMap.flowStatus).toBe(AICardStatus.FINISHED);
  });

  it("throws when a streaming update fails", async () => {
    const fake = makeFakeFetch(() => textResponse(500, "err"));
    const card = instance();
    card.inputingStarted = true;
    await expect(
      streamAICard(card, "x", false, { tokens: stubTokens, fetchFn: fake.fetchFn }),
    ).rejects.toThrow(/Failed to stream update/);
  });
});
