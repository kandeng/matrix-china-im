import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { resolveSenderDisplayName, formatOutbound } from "../src/sender-prefix.js";
import { typingDelay, checkDailyCap, mulberry32 } from "../src/pacing.js";

const FIX = "test/fixtures";

function loadFamily(dir: string): any[] {
  const p = join(FIX, dir);
  if (!existsSync(p)) return [];
  return readdirSync(p)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(p, f), "utf8")));
}

describe("AMSS TEXT-*/G.4 sender-prefix conformance", () => {
  for (const file of loadFamily("sender-prefix"))
    for (const c of file.cases)
      it(`${c.name} [${file.rules.join(",")}]`, () => {
        const cfg = c.input.config;
        const name = resolveSenderDisplayName(
          c.input.senderMxid,
          c.input.members,
          c.input.profileDisplayName ?? null,
          cfg.maxLength,
        );
        expect(formatOutbound(c.input.body, name, c.input.isGroup, cfg)).toBe(c.expected);
      });
});

describe("Part-N pacing conformance", () => {
  for (const file of loadFamily("pacing")) {
    if (file.kind === "delay")
      for (const c of file.cases)
        it(`${c.name} [${file.rules.join(",")}]`, () => {
          const rng = mulberry32(c.input.seed);
          const d = typingDelay(c.input.chars, c.input.config, rng);
          expect(d).toBeGreaterThanOrEqual(c.expected.band[0]);
          expect(d).toBeLessThanOrEqual(c.expected.band[1]);
        });
    else
      for (const c of file.cases)
        it(`${c.name} [${file.rules.join(",")}]`, () => {
          expect(checkDailyCap(c.input.count, c.input.dailyCap)).toEqual(c.expected);
        });
  }
});
