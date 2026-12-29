import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { normalizeRichText } from "../src/card.js";

const FIX = "test/fixtures";

function loadFamily(dir: string): any[] {
  const p = join(FIX, dir);
  if (!existsSync(p)) return [];
  return readdirSync(p)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(p, f), "utf8")));
}

describe("AMSS CARD-* conformance", () => {
  for (const file of loadFamily("card")) {
    const rules = file.rules.join(",");
    for (const c of file.cases) {
      it(`${c.name} [${rules}]`, () => {
        expect(normalizeRichText(c.input.card, c.input.config)).toEqual(c.expected);
      });
    }
  }
});

describe("CARD-2 additive-only invariant", () => {
  it("a custom event never replaces the m.text fallback", () => {
    const out = normalizeRichText(
      { title: "T", parts: [{ type: "text", text: "body" }] },
      { renderCards: true, emitCustomEvent: true },
    );
    const kinds = out.events.map((e) => e.kind);
    expect(kinds).toContain("text");
    expect(kinds[kinds.length - 1]).toBe("custom");
  });
});
