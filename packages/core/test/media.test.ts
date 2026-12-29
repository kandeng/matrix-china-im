import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import * as M from "../src/media.js";

const FIX = "test/fixtures";

function loadFamily(dir: string): any[] {
  const p = join(FIX, dir);
  if (!existsSync(p)) return [];
  return readdirSync(p)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(p, f), "utf8")));
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

describe("AMSS MEDIA-* conformance", () => {
  for (const file of loadFamily("media")) {
    const rules = file.rules.join(",");
    for (const c of file.cases) {
      it(`${file.kind}/${c.name} [${rules}]`, () => {
        switch (file.kind) {
          case "mime-sniff":
            expect(M.sniffMimeType(hexToBytes(c.input.hex))).toBe(c.expected);
            break;
          case "gate": {
            const cfg = c.input.config ?? {};
            const size = M.checkMediaSize(c.input.size, cfg);
            const result = size.ok ? M.checkMimeAllowed(c.input.mime, cfg) : size;
            expect(result).toEqual(c.expected);
            break;
          }
          case "msgtype":
            expect(M.msgTypeForMime(c.input.mime)).toBe(c.expected);
            break;
          case "mxc":
            expect(M.parseMxc(c.input.uri)).toEqual(c.expected);
            break;
          case "transcode":
            expect(M.transcodeDecision(c.input.mime)).toEqual(c.expected);
            break;
          case "coalesce":
            expect(
              M.coalesceCaption(c.input.arrivalKind, c.input.priorKind, c.input.deltaMs, c.input.config ?? {}),
            ).toEqual(c.expected);
            break;
          case "error-notice":
            expect(M.buildMediaErrorNotice(c.input.code, c.input.filename)).toEqual(c.expected);
            break;
          default:
            throw new Error(`unknown media fixture kind: ${file.kind}`);
        }
      });
    }
  }
});

describe("MEDIA-4/7 emit shape", () => {
  it("omits thumbnail_url on thumbnail failure (skip-only)", () => {
    const info = M.buildMediaInfo("video/mp4", 1234, { w: 640, h: 480, duration: 9000 }, null);
    expect(info).toEqual({ mimetype: "video/mp4", size: 1234, w: 640, h: 480, duration: 9000 });
    expect("thumbnail_url" in info).toBe(false);
    const ev = M.buildMediaEventContent("mxc://example.org/x", "clip.mp4", info);
    expect(ev).toEqual({ msgtype: "m.video", body: "clip.mp4", url: "mxc://example.org/x", info });
  });
});

describe("MEDIA-8 no MXC deletion", () => {
  it("exports no MXC deletion helper", () => {
    expect(Object.keys(M).some((k) => /delete|remove|purge/i.test(k) && /mxc/i.test(k))).toBe(false);
  });
});
