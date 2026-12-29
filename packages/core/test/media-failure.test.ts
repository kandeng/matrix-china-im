import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { resolveMediaFailure } from "../src/media-failure.js";
import { buildMediaFailureNotice } from "../src/media.js";

const FIX = "test/fixtures";

function loadFamily(dir: string): any[] {
  const p = join(FIX, dir);
  if (!existsSync(p)) return [];
  return readdirSync(p)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(p, f), "utf8")));
}

describe("AMSS F.3 media-failure conformance", () => {
  for (const file of loadFamily("media-failure")) {
    const rules = file.rules.join(",");
    for (const c of file.cases) {
      it(`${c.name} [${rules}]`, () => {
        expect(resolveMediaFailure(c.input)).toEqual(c.expected);
      });
    }
  }
});

describe("buildMediaFailureNotice (im.matrix_china.media_error)", () => {
  it("emits an m.notice with the machine field + provided context", () => {
    const n = buildMediaFailureNotice("expired", {
      filename: "x.jpg",
      remoteMessageId: "m1",
    });
    expect(n.msgtype).toBe("m.notice");
    expect(n.body).toBe("x.jpg: media link expired before it could be fetched");
    expect(n["im.matrix_china.media_error"]).toEqual({
      code: "expired",
      remoteMessageId: "m1",
    });
  });

  it("omits undefined optional fields (exactOptionalPropertyTypes)", () => {
    const n = buildMediaFailureNotice("corrupt");
    expect(n["im.matrix_china.media_error"]).toEqual({ code: "corrupt" });
    expect(Object.keys(n["im.matrix_china.media_error"])).toEqual(["code"]);
    expect(n.body).toBe("was corrupt and could not be decoded");
  });
});
