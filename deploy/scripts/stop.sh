#!/usr/bin/env bash
# Safe stop (design.md Part I.5, M8).
#
# Never kill on a port number alone: a freed port can be grabbed by an unrelated
# process, and a blind sweep would murder it. The PID file is the PRIMARY identity
# anchor — each bridge writes `$XDG_RUNTIME_DIR/matrix-china/<bridge>.pid` on boot
# (systemd pre-creates the dir via `RuntimeDirectory=matrix-china`). Before any
# signal we RE-VERIFY identity from `/proc/<pid>/cmdline` + process ownership
# (PID-reuse guard): a live holder whose cmdline does not match the bridge is
# FOREIGN, and we refuse to kill it (loud WARN). The port sweep is only the
# FALLBACK for hand-started processes that wrote no PID file, and it is gated by
# the SAME identity check.
#
# Signals use a ladder: SIGTERM, wait up to $STOP_GRACE_SEC for graceful exit,
# then SIGKILL. Every decision is logged. `--dry-run` reports the intended
# actions without signalling anything.
set -uo pipefail

DRY_RUN=0
STOP_GRACE_SEC="${STOP_GRACE_SEC:-10}"
RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
PID_DIR="${RUNTIME_DIR}/matrix-china"
SELF_UID="$(id -u)"

BRIDGES=(wechat-bridge wecom-bridge dingtalk-bridge)

# Identity patterns matched against the NUL-joined /proc/<pid>/cmdline.
declare -A CMDLINE_PATTERN=(
  [wechat-bridge]='matrix-china-wechat'
  [wecom-bridge]='packages/wecom/dist/main\.js'
  [dingtalk-bridge]='packages/dingtalk/dist/main\.js'
)
declare -A PORT=(
  [wechat-bridge]=9001
  [wecom-bridge]=9002
  [dingtalk-bridge]=9003
)

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help)
      echo "usage: stop.sh [--dry-run]   (STOP_GRACE_SEC=$STOP_GRACE_SEC)"
      exit 0
      ;;
    *) echo "[stop] unknown arg: $arg (ignored)" ;;
  esac
done

log() { echo "[stop] $*"; }

# True iff /proc/<pid> exists (process alive).
pid_alive() { [ -d "/proc/$1" ]; }

# True iff the pid is alive, owned by us, AND its cmdline matches the bridge
# pattern. This is the identity gate that prevents killing a foreign process
# that happened to inherit a freed port or a reused pid.
is_bridge_pid() {
  local pid="$1" pattern="$2"
  pid_alive "$pid" || return 1
  local cmd owner
  cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)" || return 1
  owner="$(stat -c '%u' "/proc/$pid" 2>/dev/null)" || return 1
  [ "$owner" = "$SELF_UID" ] || return 1
  printf '%s' "$cmd" | grep -qE "$pattern"
}

# SIGTERM → wait up to STOP_GRACE_SEC → SIGKILL. Honors --dry-run.
signal_ladder() {
  local pid="$1" bridge="$2"
  if [ "$DRY_RUN" = "1" ]; then
    log "DRY-RUN: would stop $bridge pid=$pid (TERM, then KILL after ${STOP_GRACE_SEC}s)"
    return 0
  fi
  if ! pid_alive "$pid"; then
    log "$bridge pid=$pid already gone"
    return 0
  fi
  log "stopping $bridge pid=$pid (SIGTERM)"
  kill -TERM "$pid" 2>/dev/null || true
  local waited=0
  while pid_alive "$pid" && [ "$waited" -lt "$STOP_GRACE_SEC" ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if pid_alive "$pid"; then
    log "$bridge pid=$pid did not exit in ${STOP_GRACE_SEC}s; SIGKILL"
    kill -KILL "$pid" 2>/dev/null || true
  else
    log "$bridge pid=$pid exited gracefully after ${waited}s"
  fi
}

# Ask systemd (user scope) to stop the unit first; best-effort (a hand-started
# process is outside the unit's cgroup, so this may be a no-op).
stop_unit() {
  local bridge="$1"
  if command -v systemctl >/dev/null 2>&1; then
    if [ "$DRY_RUN" = "1" ]; then
      log "DRY-RUN: would run 'systemctl --user stop ${bridge}.service'"
    else
      systemctl --user stop "${bridge}.service" 2>/dev/null || true
    fi
  fi
}

# Identity-gated fallback: sweep listeners on the bridge port and stop only those
# whose cmdline matches. Foreign holders on the port are refused (loud WARN).
sweep_port() {
  local bridge="$1" port="$2" pattern="$3"
  local pids pid
  pids="$( (ss -lptnH "sport = :${port}" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u) || true )"
  [ -n "$pids" ] || return 0
  for pid in $pids; do
    if is_bridge_pid "$pid" "$pattern"; then
      log "port sweep: $bridge listener pid=$pid on :$port"
      signal_ladder "$pid" "$bridge"
    else
      log "WARN: :$port held by pid=$pid whose cmdline is NOT $bridge; refusing to kill (foreign)"
    fi
  done
}

stop_bridge() {
  local bridge="$1"
  local pattern="${CMDLINE_PATTERN[$bridge]}"
  local port="${PORT[$bridge]}"
  local pidfile="${PID_DIR}/${bridge}.pid"

  stop_unit "$bridge"

  local stopped_via_pidfile=0
  if [ -f "$pidfile" ]; then
    local pid
    pid="$(tr -dc '0-9' < "$pidfile" 2>/dev/null)"
    if [ -n "${pid:-}" ]; then
      if is_bridge_pid "$pid" "$pattern"; then
        log "pid file $pidfile -> pid=$pid (identity verified)"
        signal_ladder "$pid" "$bridge"
        stopped_via_pidfile=1
      elif pid_alive "$pid"; then
        log "WARN: pid file $pidfile -> pid=$pid is ALIVE but its cmdline is NOT $bridge; refusing to kill (foreign/pid-reuse)"
      else
        log "pid file $pidfile -> pid=$pid is stale (not running); falling back to port sweep"
      fi
    else
      log "pid file $pidfile is empty/malformed; falling back to port sweep"
    fi
  else
    log "no pid file at $pidfile; falling back to port sweep"
  fi

  if [ "$stopped_via_pidfile" = "0" ]; then
    sweep_port "$bridge" "$port" "$pattern"
  fi
}

log "runtime dir: $PID_DIR (grace ${STOP_GRACE_SEC}s, dry-run=$DRY_RUN)"
for bridge in "${BRIDGES[@]}"; do
  stop_bridge "$bridge"
done
log "done"
