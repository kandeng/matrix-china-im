/**
 * verify-adapter-wecom (design.md Part L / M3 verifier): the WeCom
 * `RemoteAdapter`, driven by recorded WS callback frames (via the offline fake
 * transport) and recorded webhook HTTP requests, must produce exactly the
 * expected core `InboundMessage`s offline. It pins the end-to-end wiring:
 * msgid dedup, ID-3 group derivation (chattype), GA-* admission (+ bridge
 * allow-list policy), TS-2 timestamps, MEDIA-1/2 download+AES-decrypt gating,
 * and the webhook signature/echostr + encrypted-callback decode path.
 */
import crypto from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWecomAdapter } from "../src/adapter.js";
import {
  DEFAULT_WECOM_BRIDGE_CONFIG,
  type WecomBridgeConfig,
} from "../src/config.js";
import { handleWecomWebhookRequest, clearWecomWebhookTargets } from "../src/webhook.js";
import { clearOutboundReplyState } from "../src/outbound-reply.js";
import { clearWecomWsReplyContextsForAccount } from "../src/reply-context.js";
import { computeWecomMsgSignature, encryptWecomPlaintext } from "../src/crypto.js";
import { makeFakeTransport } from "./helpers/fake-transport.js";
import type { AdapterStatus, InboundMessage } from "@matrix-china-im/core";
import type { WecomWsFrame } from "../src/types.js";

interface PayloadFixture {
  reqId: string;
  body: Record<string, unknown>;
}

interface MediaFixture {
  aesKey: string;
  plaintextHex: string;
}

interface WebhookFixture {
  method: "GET" | "POST";
  echostrPlaintext?: string;
  callbackPlaintext?: Record<string, unknown>;
}

interface ExpectedMedia {
  mimeType: string;
  filename: string;
  dataHex: string;
}

interface ExpectedMessage extends Record<string, unknown> {
  media?: ExpectedMedia[];
}

interface Scenario {
  id: string;
  rules: string[];
  mode?: "ws" | "webhook";
  now: number;
  config?: Partial<WecomBridgeConfig>;
  media?: MediaFixture;
  payloads?: PayloadFixture[];
  webhook?: WebhookFixture;
  expectStatus?: number;
  expectEcho?: string;
  expectedMessages: ExpectedMessage[];
}

const FIX = join("test", "fixtures", "wecom-adapter", "verifier.json");
const scenarios = JSON.parse(readFileSync(FIX, "utf8")) as Scenario[];

const SILENT_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return SILENT_LOG;
  },
};

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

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

/** PKCS#7 pad to the WeCom media block size (32), matching crypto.ts. */
function pkcs7Pad(buf: Buffer, blockSize = 32): Buffer {
  const mod = buf.length % blockSize;
  const pad = mod === 0 ? blockSize : blockSize - mod;
  return Buffer.concat([buf, Buffer.alloc(pad, pad)]);
}

/**
 * Encrypt media bytes with the WeCom inbound-media scheme (AES-256-CBC, key =
 * 32-byte utf8 aeskey, IV = key[0..16), PKCS#7 block 32) — the exact inverse of
 * `decryptWecomMedia`, so the adapter's decrypt path is exercised end-to-end.
 */
function encryptMedia(plaintext: Uint8Array, aesKey: string): Buffer {
  const key = Buffer.from(aesKey, "utf8");
  const iv = key.subarray(0, 16);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  cipher.setAutoPadding(false);
  const padded = pkcs7Pad(Buffer.from(plaintext));
  return Buffer.concat([cipher.update(padded), cipher.final()]);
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

function msgFrame(body: unknown, reqId: string): WecomWsFrame {
  return { cmd: "aibot_msg_callback", headers: { req_id: reqId }, body };
}

function createMockRequest(params: {
  method: "GET" | "POST";
  url: string;
  body?: unknown;
}): IncomingMessage {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = params.method;
  req.url = params.url;
  if (params.method === "POST") {
    req.push(JSON.stringify(params.body ?? {}));
  }
  req.push(null);
  return req;
}

function createMockResponse(): ServerResponse & {
  _getData: () => string;
  _getStatusCode: () => number;
} {
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const mutable = res as unknown as {
    write: (...args: unknown[]) => boolean;
    end: (...args: unknown[]) => ServerResponse;
  };
  let data = "";
  mutable.write = (chunk?: unknown) => {
    data += String(chunk);
    return true;
  };
  mutable.end = (chunk?: unknown) => {
    if (chunk) data += String(chunk);
    return res;
  };
  return Object.assign(res, {
    _getData: () => data,
    _getStatusCode: () => res.statusCode,
  });
}

function assertMessages(
  messages: InboundMessage[],
  expected: ExpectedMessage[],
): void {
  const serialized = messages.map(serializeMessage);
  expect(serialized.length).toBe(expected.length);
  // Order-independent match by remoteMessageId (media adds extra awaits).
  for (const want of expected) {
    const match = serialized.find(
      (m) => m.remoteMessageId === want.remoteMessageId,
    );
    expect(match).toEqual(want);
  }
}

afterEach(() => {
  clearWecomWebhookTargets();
  clearOutboundReplyState();
  clearWecomWsReplyContextsForAccount("default");
});

describe("verify-adapter-wecom (M3 verifier)", () => {
  it("loaded recorded scenarios", () => {
    expect(scenarios.length).toBeGreaterThan(0);
  });

  for (const s of scenarios) {
    const mode = s.mode ?? "ws";
    it(`${s.id}  [${s.rules.join(", ")}]`, async () => {
      const messages: InboundMessage[] = [];
      const statuses: AdapterStatus[] = [];

      if (mode === "ws") {
        const config: WecomBridgeConfig = {
          ...DEFAULT_WECOM_BRIDGE_CONFIG,
          mode: "ws",
          botId: "bot-1",
          secret: "sec-1",
          ...(s.config ?? {}),
        };
        const transport = makeFakeTransport();
        // Pre-load the (encrypted) media bytes the fake downloader will return.
        if (s.media) {
          transport.downloadQueue.push(
            encryptMedia(hexToBytes(s.media.plaintextHex), s.media.aesKey),
          );
        }
        const adapter = createWecomAdapter(config, {
          now: () => s.now,
          log: SILENT_LOG as never,
          transportFactory: () => transport,
        });
        adapter.on("message", (m) => messages.push(m));
        adapter.on("status", (st) => statuses.push(st));

        await adapter.start();
        expect(adapter.getStatus().connected).toBe(true);

        for (const p of s.payloads ?? []) {
          transport.pushMessage(msgFrame(p.body, p.reqId));
        }
        await flush();

        assertMessages(messages, s.expectedMessages);
        await adapter.stop();
        expect(adapter.getStatus().connected).toBe(false);
        return;
      }

      // ---- webhook mode ----
      const config: WecomBridgeConfig = {
        ...DEFAULT_WECOM_BRIDGE_CONFIG,
        mode: "webhook",
        ...(s.config ?? {}),
      };
      const adapter = createWecomAdapter(config, {
        now: () => s.now,
        log: SILENT_LOG as never,
      });
      adapter.on("message", (m) => messages.push(m));
      adapter.on("status", (st) => statuses.push(st));

      await adapter.start();
      expect(adapter.getStatus().connected).toBe(true);

      const token = config.token;
      const aesKey = config.encodingAESKey;
      const path = config.webhookPath;
      const timestamp = "1700000000";
      const nonce = "nonce-verifier";
      const wh = s.webhook;
      expect(wh).toBeDefined();

      let req: IncomingMessage;
      if (wh?.method === "GET") {
        const echostr = encryptWecomPlaintext({
          encodingAESKey: aesKey,
          plaintext: wh.echostrPlaintext ?? "",
        });
        const signature = computeWecomMsgSignature({
          token,
          timestamp,
          nonce,
          encrypt: echostr,
        });
        req = createMockRequest({
          method: "GET",
          url: `${path}?msg_signature=${encodeURIComponent(signature)}&timestamp=${timestamp}&nonce=${nonce}&echostr=${encodeURIComponent(echostr)}`,
        });
      } else {
        const encrypt = encryptWecomPlaintext({
          encodingAESKey: aesKey,
          plaintext: JSON.stringify(wh?.callbackPlaintext ?? {}),
        });
        const signature = computeWecomMsgSignature({
          token,
          timestamp,
          nonce,
          encrypt,
        });
        req = createMockRequest({
          method: "POST",
          url: `${path}?msg_signature=${encodeURIComponent(signature)}&timestamp=${timestamp}&nonce=${nonce}`,
          body: { encrypt },
        });
      }

      const res = createMockResponse();
      const handled = await handleWecomWebhookRequest(req, res);
      expect(handled).toBe(true);
      if (s.expectStatus !== undefined) {
        expect(res._getStatusCode()).toBe(s.expectStatus);
      }
      if (s.expectEcho !== undefined) {
        expect(res._getData()).toBe(s.expectEcho);
      }
      await flush();

      assertMessages(messages, s.expectedMessages);
      await adapter.stop();
      expect(adapter.getStatus().connected).toBe(false);
    });
  }
});
