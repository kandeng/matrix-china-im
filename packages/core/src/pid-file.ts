/**
 * I.5 PID-file helpers (design.md Part I.5, M8).
 *
 * `deploy/scripts/stop.sh` must never kill on a port number alone: a freed port
 * can be grabbed by an unrelated process. The PID file is the primary identity
 * anchor — each bridge publishes `$XDG_RUNTIME_DIR/matrix-china/<bridge>.pid`
 * on start (systemd pre-creates the dir via `RuntimeDirectory=matrix-china`),
 * and stop.sh re-verifies `/proc/<pid>/cmdline` + ownership before signalling
 * (PID-reuse guard). The port sweep is only the fallback for hand-started
 * processes that wrote no PID file.
 *
 * Degrade-safe by design: an unset `XDG_RUNTIME_DIR`, an unwritable dir, or a
 * PID file held by a LIVE different process never aborts the boot — the bridge
 * starts without a PID file and stop.sh falls back to the identity-gated sweep.
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Runtime dir name under `$XDG_RUNTIME_DIR` (matches `RuntimeDirectory=matrix-china`). */
export const PID_DIR_NAME = "matrix-china";

/** A held PID file; `release()` removes it iff it still records our pid. */
export interface PidFileHandle {
  readonly path: string;
  readonly pid: number;
  /** Remove the PID file iff it still holds {@link PidFileHandle.pid}. */
  release(): void;
}

/** Resolve the PID dir from an env record (`null` when `XDG_RUNTIME_DIR` is unset). */
export function pidFileDir(env: Record<string, string | undefined>): string | null {
  const xdg = env.XDG_RUNTIME_DIR;
  if (xdg === undefined || xdg === "") return null;
  return join(xdg, PID_DIR_NAME);
}

/** The PID file path for one bridge (`<dir>/<bridge>.pid`). */
export function pidFilePath(dir: string, bridge: string): string {
  return join(dir, `${bridge}.pid`);
}

/** Read a PID file; `null` when absent, unreadable, or not a positive integer. */
export function readPidFile(path: string): number | null {
  try {
    const n = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Signal-0 liveness probe (`false` for dead or nonexistent pids). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquire `<dir>/<bridge>.pid` (mkdir 0700, file 0600). A stale file (holder dead)
 * is taken over; a file held by a LIVE different pid is NEVER overwritten
 * (two bridges must not share one identity anchor). Returns `null` on any
 * refusal/failure — the caller logs and boots without a PID file.
 */
export function acquirePidFileIn(
  dir: string,
  bridge: string,
  pid: number,
  log?: (message: string) => void,
): PidFileHandle | null {
  const path = pidFilePath(dir, bridge);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best effort: the dir may pre-exist with systemd's RuntimeDirectoryMode */
    }
    const existing = readPidFile(path);
    if (existing !== null && existing !== pid && pidAlive(existing)) {
      log?.(`pid file ${path} held by live pid ${existing}; booting without it`);
      return null;
    }
    writeFileSync(path, `${pid}\n`, { mode: 0o600 });
    return { path, pid, release: (): void => releasePidFile(path, pid) };
  } catch (err) {
    log?.(`pid file acquire failed (${path}): ${String(err)}`);
    return null;
  }
}

/** Env-resolving wrapper of {@link acquirePidFileIn} for bridge boots. */
export function acquirePidFile(
  env: Record<string, string | undefined>,
  bridge: string,
  pid: number,
  log?: (message: string) => void,
): PidFileHandle | null {
  const dir = pidFileDir(env);
  if (dir === null) {
    log?.("XDG_RUNTIME_DIR unset; no pid file (stop.sh falls back to the identity-gated port sweep)");
    return null;
  }
  return acquirePidFileIn(dir, bridge, pid, log);
}

/** Remove a PID file iff it still records `pid` (never delete a successor's). */
export function releasePidFile(path: string, pid: number): void {
  try {
    if (readPidFile(path) === pid) rmSync(path, { force: true });
  } catch {
    /* best effort: a leftover file is stale-detected by stop.sh */
  }
}
