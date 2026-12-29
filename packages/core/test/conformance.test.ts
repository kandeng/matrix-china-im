import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { sanitizeRemoteString } from "../src/sanitize.js";
import { admitGroupMessage } from "../src/group-admission.js";
import {
  resolveInboundTimestamp,
  isFutureSkew,
  withinCatchupWindow,
} from "../src/timestamps.js";
import { deriveIsGroup } from "../src/ids.js";

const FIX = "test/fixtures";

function loadFamily(dir: string): any[] {
  const p = join(FIX, dir);
  if (!existsSync(p)) return [];
  return readdirSync(p)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(p, f), "utf8")));
}

describe("AMSS SANITIZE-* conformance", () => {
  for (const file of loadFamily("sanitize"))
    for (const c of file.cases)
      it(`${c.name} [${file.rules.join(",")}]`, () => {
        expect(sanitizeRemoteString(c.input, c.options)).toBe(c.expected);
      });
});

describe("AMSS GA-* conformance", () => {
  for (const file of loadFamily("group-admission"))
    for (const c of file.cases)
      it(`${c.name} [${file.rules.join(",")}]`, () => {
        expect(admitGroupMessage(c.input)).toEqual(c.expected);
      });
});

describe("AMSS TS-* conformance", () => {
  for (const file of loadFamily("timestamps"))
    for (const c of file.cases)
      it(`${c.name} [${file.rules.join(",")}]`, () => {
        const r =
          c.fn === "resolveInboundTimestamp"
            ? resolveInboundTimestamp(c.input.remoteCreatedAt, c.input.localReceiveMs)
            : c.fn === "isFutureSkew"
              ? isFutureSkew(c.input.ts, c.input.nowMs)
              : withinCatchupWindow(c.input.ts, c.input.nowMs);
        expect(r).toBe(c.expected);
      });
});

describe("AMSS ID-* conformance", () => {
  for (const file of loadFamily("ids"))
    for (const c of file.cases)
      it(`${c.name} [${file.rules.join(",")}]`, () => {
        expect(
          deriveIsGroup(
            c.input.platform,
            c.input.remoteConversationId,
            c.input.conversationType,
          ),
        ).toBe(c.expected);
      });
});
