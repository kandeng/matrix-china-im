import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createDingtalkAdapter } from "../src/adapter.js";
import { DEFAULT_DINGTALK_BRIDGE_CONFIG } from "../src/config.js";
import { makeFakeFetch, jsonResponse } from "./helpers/fake-fetch.js";
import { makeFakeTransport } from "./helpers/fake-transport.js";
import type { TokenManager } from "../src/token.js";
import type { InboundMessage, AdapterStatus } from "@matrix-china-im/core";
import type { DingtalkRawMessage } from "../src/types.js";

/**
 * verify-adapter-dingtalk (DESIGN.md Part L / M2 verifier): the DingTalk
 * RemoteAdapter, driven by recorded stream payloads + a fake transport and fake
 * fetch, must produce exactly the expected core `InboundMessage`s offline. It
 * pins the end-to-end wiring: ACK + stream dedup, ID-3 group derivation, GA-*
 * admission (+ bridge allow-list policy), TS-2 timestamps, and MEDIA-1/2 gating.
 */

interface PayloadFixture {
  messageId: string;
  raw: DingtalkRawMessage;
}

interface DownloadFixture {
  contentType?: string;
  bytesHex: string;
}

interface ExpectedMedia {
  mimeType: string;
  filename: string;
  dataHex: string;
}

interface ExpectedMessage extends Omit<Record<string, unknown>, "media"> {
  media?: ExpectedMedia[];
}

interface Scenario {
  id: string;
  rules: string[];
  now: number;
  config?: Partial<typeof DEFAULT_DINGTALK_BRIDGE_CONFIG>;
  downloads?: Record<string, DownloadFixture>;
  payloads: PayloadFixture[];
  expectedMessages: ExpectedMessage[];
  expectedAckedCount?: number;
}

const FIX = join("test", "fixtures", "dingtalk-adapter", "verifier.json");
const scenarios = JSON.parse(readFileSync(FIX, "utf8")) as Scenario[];

const TOKENS: TokenManager = {
  getAccessToken: async () => "tok-verifier",
  clear() {},
  isCached: () => false,
};

const SILENT_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return SILENT_LOG;
  },
};

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Build a fake fetch that serves download-url + file-GET from the fixture map. */
function makeDownloadFetch(downloads: Record<string, DownloadFixture>) {
  return makeFakeFetch(((url: string, init: RequestInit): Response => {
    if (url.includes("/v1.0/robot/messageFiles/download")) {
      const body = JSON.parse(init.body as string) as { downloadCode?: string };
      const code = body.downloadCode ?? "";
      if (!(code in downloads)) return jsonResponse(404, {});
      return jsonResponse(200, { downloadUrl: `https://files.test/${code}` });
    }
    if (url.startsWith("https://files.test/")) {
      const code = url.slice("https://files.test/".length);
      const d = downloads[code];
      if (!d) return new Response("missing", { status: 404 });
      const headers: Record<string, string> = {};
      if (d.contentType) headers["Content-Type"] = d.contentType;
      return new Response(hexToBytes(d.bytesHex) as unknown as BodyInit, {
        status: 200,
        headers,
      });
    }
    return jsonResponse(404, {});
  }) as never);
}

/** Serialize an emitted InboundMessage into the fixture's comparable shape. */
function serializeMessage(m: InboundMessage): ExpectedMessage {
  const out: Record<string, unknown> = {
    platform: m.platform,
    remoteConversationId: m.remoteConversationId,
    conversationName: m.conversationName,
    isGroup: m.isGroup,
    remoteSenderId: m.remoteSenderId,
    senderName: m.senderName,
    remoteMessageId: m.remoteMessageId,
    timestamp: m.timestamp,
  };
  if (m.text !== undefined) out.text = m.text;
  if (m.media !== undefined) {
    out.media = m.media.map((att) => ({
      mimeType: att.mimeType,
      filename: att.filename,
      dataHex: bytesToHex(att.data),
    }));
  }
  return out as ExpectedMessage;
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("verify-adapter-dingtalk (M2 verifier)", () => {
  it("loaded recorded scenarios", () => {
    expect(scenarios.length).toBeGreaterThan(0);
  });

  for (const s of scenarios) {
    it(`${s.id}  [${s.rules.join(", ")}]`, async () => {
      const config = {
        ...DEFAULT_DINGTALK_BRIDGE_CONFIG,
        clientId: "robot-app",
        clientSecret: "secret",
        ...(s.config ?? {}),
      };
      const fake = makeDownloadFetch(s.downloads ?? {});
      const transport = makeFakeTransport();
      const adapter = createDingtalkAdapter(config, {
        fetchFn: fake.fetchFn,
        now: () => s.now,
        log: SILENT_LOG as never,
        tokens: TOKENS,
        transportFactory: () => transport,
      });

      const messages: InboundMessage[] = [];
      const statuses: AdapterStatus[] = [];
      adapter.on("message", (m) => messages.push(m));
      adapter.on("status", (st) => statuses.push(st));

      await adapter.start();
      expect(adapter.getStatus().connected).toBe(true);
      expect(statuses.at(-1)?.connected).toBe(true);

      for (const p of s.payloads) {
        transport.push({ messageId: p.messageId, data: JSON.stringify(p.raw) });
      }
      await flush();

      const serialized = messages.map(serializeMessage);
      expect(serialized.length).toBe(s.expectedMessages.length);
      // Order-independent match by remoteMessageId (media adds extra awaits).
      for (const expected of s.expectedMessages) {
        const match = serialized.find(
          (m) => m.remoteMessageId === expected.remoteMessageId,
        );
        expect(match).toEqual(expected);
      }

      if (s.expectedAckedCount !== undefined) {
        expect(transport.acked.length).toBe(s.expectedAckedCount);
      }

      await adapter.stop();
      expect(adapter.getStatus().connected).toBe(false);
    });
  }
});
