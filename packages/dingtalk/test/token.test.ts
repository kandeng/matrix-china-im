import { describe, it, expect } from "vitest";
import { createTokenManager } from "../src/token.js";
import { makeFakeFetch, jsonResponse, textResponse } from "./helpers/fake-fetch.js";

describe("createTokenManager", () => {
  it("caches a token and refreshes 5 minutes before expiry", async () => {
    let now = 0;
    const fake = makeFakeFetch(() =>
      jsonResponse(200, { accessToken: "t1", expireIn: 7200 }),
    );
    const mgr = createTokenManager({ fetchFn: fake.fetchFn, now: () => now });

    expect(await mgr.getAccessToken("app", "sec")).toBe("t1");
    expect(await mgr.getAccessToken("app", "sec")).toBe("t1");
    expect(fake.calls).toHaveLength(1); // second served from cache
    expect(mgr.isCached("app")).toBe(true);

    // Advance past (expiry - buffer): 7200s - 300s = 6900s.
    now = 6_900_001;
    expect(mgr.isCached("app")).toBe(false);
    await mgr.getAccessToken("app", "sec");
    expect(fake.calls).toHaveLength(2); // refetched
  });

  it("caches per clientId", async () => {
    const fake = makeFakeFetch(() =>
      jsonResponse(200, { accessToken: "t", expireIn: 7200 }),
    );
    const mgr = createTokenManager({ fetchFn: fake.fetchFn, now: () => 0 });
    await mgr.getAccessToken("app1", "s");
    await mgr.getAccessToken("app2", "s");
    expect(fake.calls).toHaveLength(2);
    mgr.clear("app1");
    expect(mgr.isCached("app1")).toBe(false);
    expect(mgr.isCached("app2")).toBe(true);
  });

  it("throws on an HTTP error", async () => {
    const fake = makeFakeFetch(() => textResponse(401, "nope"));
    const mgr = createTokenManager({ fetchFn: fake.fetchFn, now: () => 0 });
    await expect(mgr.getAccessToken("app", "sec")).rejects.toThrow(/HTTP 401/);
  });

  it("throws when the response lacks accessToken", async () => {
    const fake = makeFakeFetch(() => jsonResponse(200, { expireIn: 100 }));
    const mgr = createTokenManager({ fetchFn: fake.fetchFn, now: () => 0 });
    await expect(mgr.getAccessToken("app", "sec")).rejects.toThrow(
      /missing accessToken/,
    );
  });

  it("posts appKey/appSecret to the OAuth endpoint", async () => {
    const fake = makeFakeFetch(() =>
      jsonResponse(200, { accessToken: "t", expireIn: 100 }),
    );
    const mgr = createTokenManager({ fetchFn: fake.fetchFn, now: () => 0 });
    await mgr.getAccessToken("myKey", "mySecret");
    expect(fake.calls[0].url).toContain("/v1.0/oauth2/accessToken");
    expect(JSON.parse(fake.calls[0].body as string)).toEqual({
      appKey: "myKey",
      appSecret: "mySecret",
    });
  });
});
