/**
 * I.5 PID-file helper tests (M8 Batch A): acquire/read/release round-trip, the
 * live-holder refusal, stale takeover, and the degrade-safe env resolution.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PID_DIR_NAME,
  acquirePidFile,
  acquirePidFileIn,
  pidAlive,
  pidFileDir,
  pidFilePath,
  readPidFile,
  releasePidFile,
} from "../src/pid-file.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "mci-pidfile-"));
}

/** A pid that cannot exist (above any sane pid_max) → always dead. */
const DEAD_PID = 99_999_999;

describe("pidFileDir / pidFilePath", () => {
  it("resolves $XDG_RUNTIME_DIR/matrix-china", () => {
    expect(pidFileDir({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(`/run/user/1000/${PID_DIR_NAME}`);
  });
  it("is null when XDG_RUNTIME_DIR is unset or empty (degrade-safe)", () => {
    expect(pidFileDir({})).toBeNull();
    expect(pidFileDir({ XDG_RUNTIME_DIR: "" })).toBeNull();
  });
  it("builds <dir>/<bridge>.pid", () => {
    expect(pidFilePath("/run/user/1000/matrix-china", "wecom-bridge")).toBe(
      "/run/user/1000/matrix-china/wecom-bridge.pid",
    );
  });
});

describe("acquirePidFileIn", () => {
  it("writes the pid (0600-ish) and reads it back; release removes it", () => {
    const dir = tempDir();
    const handle = acquirePidFileIn(dir, "wecom-bridge", process.pid);
    expect(handle).not.toBeNull();
    const path = pidFilePath(dir, "wecom-bridge");
    expect(readPidFile(path)).toBe(process.pid);
    expect(Number.parseInt(readFileSync(path, "utf8").trim(), 10)).toBe(process.pid);
    handle?.release();
    expect(readPidFile(path)).toBeNull();
  });

  it("refuses to overwrite a file held by a LIVE different pid", () => {
    const dir = tempDir();
    const first = acquirePidFileIn(dir, "wechat-bridge", process.pid);
    expect(first).not.toBeNull();
    const logs: string[] = [];
    const second = acquirePidFileIn(dir, "wechat-bridge", DEAD_PID === process.pid ? 1 : DEAD_PID, (m) => logs.push(m));
    expect(second).toBeNull();
    expect(logs.join(" ")).toContain("held by live pid");
    // The original holder's file is untouched.
    expect(readPidFile(pidFilePath(dir, "wechat-bridge"))).toBe(process.pid);
    first?.release();
  });

  it("takes over a STALE file (holder dead)", () => {
    const dir = tempDir();
    const path = pidFilePath(dir, "dingtalk-bridge");
    writeFileSync(path, `${DEAD_PID}\n`);
    const handle = acquirePidFileIn(dir, "dingtalk-bridge", process.pid);
    expect(handle).not.toBeNull();
    expect(readPidFile(path)).toBe(process.pid);
    handle?.release();
  });

  it("release never deletes a successor's pid file", () => {
    const dir = tempDir();
    const first = acquirePidFileIn(dir, "wecom-bridge", process.pid);
    expect(first).not.toBeNull();
    // Simulate a successor: overwrite with another (dead) pid, then release the old.
    writeFileSync(pidFilePath(dir, "wecom-bridge"), `${DEAD_PID}\n`);
    first?.release();
    expect(readPidFile(pidFilePath(dir, "wecom-bridge"))).toBe(DEAD_PID);
  });
});

describe("acquirePidFile (env-resolving)", () => {
  it("returns null and logs when XDG_RUNTIME_DIR is unset", () => {
    const logs: string[] = [];
    expect(acquirePidFile({}, "wecom-bridge", process.pid, (m) => logs.push(m))).toBeNull();
    expect(logs.join(" ")).toContain("XDG_RUNTIME_DIR unset");
  });
  it("acquires under the env-provided runtime dir", () => {
    const dir = tempDir();
    const handle = acquirePidFile({ XDG_RUNTIME_DIR: dir }, "wecom-bridge", process.pid);
    expect(handle).not.toBeNull();
    expect(handle?.path).toBe(pidFilePath(join(dir, PID_DIR_NAME), "wecom-bridge"));
    handle?.release();
  });
});

describe("readPidFile / pidAlive", () => {
  it("readPidFile is null for absent or malformed files", () => {
    const dir = tempDir();
    expect(readPidFile(join(dir, "nope.pid"))).toBeNull();
    const bad = join(dir, "bad.pid");
    writeFileSync(bad, "not-a-number\n");
    expect(readPidFile(bad)).toBeNull();
    const neg = join(dir, "neg.pid");
    writeFileSync(neg, "-5\n");
    expect(readPidFile(neg)).toBeNull();
  });
  it("pidAlive: self is alive, an impossible pid is dead", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(DEAD_PID)).toBe(false);
  });
});
