import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearWecomWebhookTargets,
  handleWecomWebhookRequest,
  parseWecomPlainMessage,
  registerWecomWebhookTarget,
  type WecomWebhookMessageMeta,
} from "../src/webhook.js";
import {
  clearOutboundReplyState,
  consumeResponseUrl,
} from "../src/outbound-reply.js";
import {
  computeWecomMsgSignature,
  encryptWecomPlaintext,
} from "../src/crypto.js";
import type { WecomInboundMessage } from "../src/types.js";

const TOKEN = "test-token";
const AES_KEY = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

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

interface Captured {
  msg: WecomInboundMessage;
  meta: WecomWebhookMessageMeta;
}

function registerTarget(
  path: string,
  captured: Captured[],
): () => void {
  return registerWecomWebhookTarget({
    path,
    account: { accountId: "default", token: TOKEN, encodingAESKey: AES_KEY, receiveId: "" },
    onMessage: (msg, meta) => captured.push({ msg, meta }),
  });
}

afterEach(() => {
  clearWecomWebhookTargets();
  clearOutboundReplyState();
});

describe("handleWecomWebhookRequest GET verification", () => {
  it("echoes the decrypted echostr on a valid signature", async () => {
    const unregister = registerTarget("/hook-verify", []);
    try {
      const timestamp = "13500001234";
      const nonce = "123412323";
      const echostr = encryptWecomPlaintext({ encodingAESKey: AES_KEY, plaintext: "ping" });
      const signature = computeWecomMsgSignature({ token: TOKEN, timestamp, nonce, encrypt: echostr });
      const req = createMockRequest({
        method: "GET",
        url: `/hook-verify?msg_signature=${encodeURIComponent(signature)}&timestamp=${timestamp}&nonce=${nonce}&echostr=${encodeURIComponent(echostr)}`,
      });
      const res = createMockResponse();
      const handled = await handleWecomWebhookRequest(req, res);
      expect(handled).toBe(true);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getData()).toBe("ping");
    } finally {
      unregister();
    }
  });

  it("rejects an invalid signature with 401", async () => {
    const unregister = registerTarget("/hook-bad", []);
    try {
      const echostr = encryptWecomPlaintext({ encodingAESKey: AES_KEY, plaintext: "ping" });
      const req = createMockRequest({
        method: "GET",
        url: `/hook-bad?msg_signature=deadbeef&timestamp=1&nonce=2&echostr=${encodeURIComponent(echostr)}`,
      });
      const res = createMockResponse();
      const handled = await handleWecomWebhookRequest(req, res);
      expect(handled).toBe(true);
      expect(res._getStatusCode()).toBe(401);
    } finally {
      unregister();
    }
  });

  it("rejects missing query params with 400", async () => {
    const unregister = registerTarget("/hook-missing", []);
    try {
      const req = createMockRequest({ method: "GET", url: "/hook-missing?timestamp=1" });
      const res = createMockResponse();
      await handleWecomWebhookRequest(req, res);
      expect(res._getStatusCode()).toBe(400);
    } finally {
      unregister();
    }
  });

  it("returns false for an unregistered path", async () => {
    const req = createMockRequest({ method: "GET", url: "/nope?timestamp=1&nonce=2" });
    const res = createMockResponse();
    const handled = await handleWecomWebhookRequest(req, res);
    expect(handled).toBe(false);
  });
});

describe("handleWecomWebhookRequest POST callback", () => {
  it("decodes an encrypted callback, registers response_url, and acks", async () => {
    const captured: Captured[] = [];
    const unregister = registerTarget("/hook-msg", captured);
    try {
      const timestamp = "1700000000";
      const nonce = "nonce-1";
      const plain = JSON.stringify({
        msgid: "msg-1",
        chattype: "single",
        from: { userid: "u1", name: "Alice" },
        msgtype: "text",
        text: { content: "hello" },
        response_url: "https://example.test/reply",
      });
      const encrypt = encryptWecomPlaintext({ encodingAESKey: AES_KEY, plaintext: plain });
      const signature = computeWecomMsgSignature({ token: TOKEN, timestamp, nonce, encrypt });
      const req = createMockRequest({
        method: "POST",
        url: `/hook-msg?msg_signature=${encodeURIComponent(signature)}&timestamp=${timestamp}&nonce=${nonce}`,
        body: { encrypt },
      });
      const res = createMockResponse();
      const handled = await handleWecomWebhookRequest(req, res);
      expect(handled).toBe(true);
      expect(res._getStatusCode()).toBe(200);

      expect(captured).toHaveLength(1);
      expect(captured[0]?.msg.msgid).toBe("msg-1");
      expect(captured[0]?.msg.text?.content).toBe("hello");
      expect(captured[0]?.meta.to).toBe("u1");
      expect(captured[0]?.meta.responseUrl).toBe("https://example.test/reply");

      // The reply body is an encrypted envelope.
      const reply = JSON.parse(res._getData()) as { encrypt: string; msgsignature: string };
      expect(typeof reply.encrypt).toBe("string");
      expect(typeof reply.msgsignature).toBe("string");

      // response_url is consumable by the outbound webhook sender.
      expect(
        consumeResponseUrl({ accountId: "default", to: "u1" }),
      ).toBe("https://example.test/reply");
    } finally {
      unregister();
    }
  });

  it("rejects an invalid signature with 401", async () => {
    const captured: Captured[] = [];
    const unregister = registerTarget("/hook-badpost", captured);
    try {
      const encrypt = encryptWecomPlaintext({
        encodingAESKey: AES_KEY,
        plaintext: JSON.stringify({ msgtype: "text" }),
      });
      const req = createMockRequest({
        method: "POST",
        url: "/hook-badpost?msg_signature=deadbeef&timestamp=1&nonce=2",
        body: { encrypt },
      });
      const res = createMockResponse();
      await handleWecomWebhookRequest(req, res);
      expect(res._getStatusCode()).toBe(401);
      expect(captured).toHaveLength(0);
    } finally {
      unregister();
    }
  });

  it("rejects a body with no encrypt field with 400", async () => {
    const unregister = registerTarget("/hook-noenc", []);
    try {
      const req = createMockRequest({
        method: "POST",
        url: "/hook-noenc?msg_signature=x&timestamp=1&nonce=2",
        body: { nope: true },
      });
      const res = createMockResponse();
      await handleWecomWebhookRequest(req, res);
      expect(res._getStatusCode()).toBe(400);
    } finally {
      unregister();
    }
  });
});

describe("parseWecomPlainMessage", () => {
  it("parses a JSON plaintext", () => {
    const msg = parseWecomPlainMessage(
      JSON.stringify({ msgid: "j1", msgtype: "text", text: { content: "hi" } }),
    );
    expect(msg.msgid).toBe("j1");
    expect(msg.text?.content).toBe("hi");
  });

  it("parses an XML plaintext (minimal fields)", () => {
    const xml =
      "<xml><MsgType>text</MsgType><ChatType>group</ChatType><ChatId>g1</ChatId>" +
      "<MsgId>x1</MsgId><From><UserId>u9</UserId><Name>Bob</Name></From>" +
      "<Text><Content>hey</Content></Text><WebhookUrl>https://e.test/r</WebhookUrl></xml>";
    const msg = parseWecomPlainMessage(xml);
    expect(msg.msgtype).toBe("text");
    expect(msg.chattype).toBe("group");
    expect(msg.chatid).toBe("g1");
    expect(msg.msgid).toBe("x1");
    expect(msg.from?.userid).toBe("u9");
    expect(msg.text?.content).toBe("hey");
    expect(msg.response_url).toBe("https://e.test/r");
  });

  it("returns an empty message for invalid JSON", () => {
    expect(parseWecomPlainMessage("{not json")).toEqual({});
  });
});
