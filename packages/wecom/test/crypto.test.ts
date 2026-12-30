import crypto from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  computeWecomMsgSignature,
  decryptWecomEncrypted,
  decryptWecomMedia,
  encryptWecomPlaintext,
  verifyWecomSignature,
} from "../src/crypto.js";

const PKCS7_BLOCK_SIZE = 32;

function pkcs7Pad(buffer: Buffer, blockSize: number): Buffer {
  const mod = buffer.length % blockSize;
  const pad = mod === 0 ? blockSize : blockSize - mod;
  return Buffer.concat([buffer, Buffer.alloc(pad, pad)]);
}

function encryptMedia(plaintext: Buffer, key: string): Buffer {
  const aesKey = Buffer.from(key, "utf8");
  const iv = aesKey.subarray(0, 16);
  const cipher = crypto.createCipheriv("aes-256-cbc", aesKey, iv);
  cipher.setAutoPadding(false);
  const padded = pkcs7Pad(plaintext, PKCS7_BLOCK_SIZE);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

describe("wecom media crypto", () => {
  it("decrypts ws media using the per-message aeskey", () => {
    const key = "12345678901234567890123456789012";
    const encrypted = encryptMedia(Buffer.from("hello ws", "utf8"), key);

    const decrypted = decryptWecomMedia({
      encryptedBuffer: encrypted,
      decryptionKey: key,
    });

    expect(decrypted.toString("utf8")).toBe("hello ws");
  });

  it("decrypts webhook media using a base64-encoded encodingAESKey", () => {
    const key = "abcdefghijklmnopqrstuvwxyz123456";
    const encrypted = encryptMedia(Buffer.from("hello webhook", "utf8"), key);
    const encodingAESKey = Buffer.from(key, "utf8")
      .toString("base64")
      .replace(/=+$/u, "");

    const decrypted = decryptWecomMedia({
      encryptedBuffer: encrypted,
      decryptionKey: encodingAESKey,
    });

    expect(decrypted.toString("utf8")).toBe("hello webhook");
  });

  it("rejects an empty buffer", () => {
    expect(() =>
      decryptWecomMedia({
        encryptedBuffer: Buffer.alloc(0),
        decryptionKey: "12345678901234567890123456789012",
      }),
    ).toThrow(/cannot be empty/);
  });

  it("rejects an invalid-length key", () => {
    expect(() =>
      decryptWecomMedia({
        encryptedBuffer: Buffer.from("x"),
        decryptionKey: "too-short",
      }),
    ).toThrow(/invalid media AES key/);
  });
});

describe("wecom webhook signature", () => {
  it("is the sha1 of the sorted [token,timestamp,nonce,encrypt]", () => {
    const sig = computeWecomMsgSignature({
      token: "t",
      timestamp: "1",
      nonce: "n",
      encrypt: "e",
    });
    // sorted -> ["1","e","n","t"] -> "1ent"
    expect(sig).toBe(crypto.createHash("sha1").update("1ent").digest("hex"));
  });

  it("verifies a matching signature and rejects a bad one", () => {
    const params = { token: "tok", timestamp: "1700000000", nonce: "abc", encrypt: "ENC" };
    const sig = computeWecomMsgSignature(params);
    expect(verifyWecomSignature({ ...params, signature: sig })).toBe(true);
    expect(verifyWecomSignature({ ...params, signature: "deadbeef" })).toBe(false);
  });
});

describe("wecom callback encrypt/decrypt", () => {
  const encodingAESKey = crypto
    .randomBytes(32)
    .toString("base64")
    .replace(/=+$/u, "");

  it("round-trips a plaintext payload with a receiveId trailer", () => {
    const receiveId = "wwcorpid123";
    const plaintext = JSON.stringify({ msgtype: "text", text: { content: "hi" } });
    const encrypt = encryptWecomPlaintext({ encodingAESKey, receiveId, plaintext });
    const decrypted = decryptWecomEncrypted({ encodingAESKey, receiveId, encrypt });
    expect(decrypted).toBe(plaintext);
  });

  it("throws when the receiveId trailer does not match", () => {
    const receiveId = "wwcorpid123";
    const encrypt = encryptWecomPlaintext({
      encodingAESKey,
      receiveId,
      plaintext: "payload",
    });
    expect(() =>
      decryptWecomEncrypted({ encodingAESKey, receiveId: "wrong", encrypt }),
    ).toThrow(/receiveId mismatch/);
  });
});
