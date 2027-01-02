/**
 * The control-room runtime dispatcher (design.md G.3 / I.11, M6 Batch B).
 *
 * {@link ControlRoomDispatcher} is the {@link ControlRoomSink} the pure receiver
 * ({@link processTransaction}) hands control-room events to. It resolves the
 * sender's power level (I.11 authz layer 1) via `client.getPowerLevels`, runs the
 * pure {@link handleControlCommand} two-layer authz + command surface, and posts
 * the resulting `m.notice` back into the room as the AS bot (NOTICE-1 — never an
 * actionable `m.text`, so no bot↔bot loop). An unauthorized attempt is rejected,
 * logged, and counted (I.11 reject+log+alert) via the security metric.
 *
 * Dispatch is async (a power-level read + a send), so {@link submit} fires and
 * tracks the work and {@link settle} awaits it — giving the runtime/drain loop the
 * same determinism the outbound pipeline has.
 */
import { powerLevelFor, type MatrixClient } from "./client.js";
import { body, type ControlRoomSink, type MatrixEvent } from "./appservice.js";
import {
  handleControlCommand,
  parseControlCommand,
  type AuthzDenyReason,
  type ControlCommandContext,
  type ControlRoomAuthz,
  type ControlRoomDeps,
  type NoticeEvent,
  type ParsedCommand,
} from "../control-room.js";
import type { HealthReport } from "../health.js";
import type { PortalRow } from "../store.js";
import type { BridgeMetrics } from "../metrics.js";

export interface ControlRoomDispatcherDeps {
  /** The Matrix client seam (live or fake) used for PL reads + the notice send. */
  client: MatrixClient;
  /** The AS bot MXID that owns the control room and posts feedback. */
  botUserId: string;
  /** I.11 authz config (control rooms, admins allowlist, PL minimums). */
  authz: ControlRoomAuthz;
  /** I.1 `/health` provider (backs `!status`). */
  getHealth(): HealthReport;
  /** Mapped portals (backs `!list-portals`). */
  listPortals(): PortalRow[];
  /** Re-queue failed outbox entries (backs `!retry-failed`); returns the count. */
  retryFailed(): number;
  /** Optional per-platform login handler (backs `!<platform> login`). */
  login?: ((platform: string) => NoticeEvent) | undefined;
  /** Optional metrics facade (I.11 unauthorized-attempt counter). */
  metrics?: BridgeMetrics | undefined;
  /** Optional structured log sink (I.3: ids yes, secrets never). */
  log?: ((message: string) => void) | undefined;
}

/**
 * The {@link ControlRoomSink} implementation wiring the pure control-room surface
 * to a live {@link MatrixClient}. Holds a mutable set of control-room ids so the
 * runtime can add a freshly-provisioned room (I.11: the AS bot creates/owns it)
 * without mutating the injected authz config.
 */
export class ControlRoomDispatcher implements ControlRoomSink {
  private readonly inflight = new Set<Promise<void>>();
  private readonly roomIds: string[];

  constructor(private readonly deps: ControlRoomDispatcherDeps) {
    this.roomIds = [...deps.authz.controlRoomIds];
  }

  /**
   * Register an additional control room (e.g. one just provisioned at start()).
   * Idempotent. The effective authz used at dispatch time includes it.
   */
  addControlRoom(roomId: string): void {
    if (!this.roomIds.includes(roomId)) this.roomIds.push(roomId);
  }

  /** The effective control-room ids (configured + provisioned). */
  controlRoomIds(): readonly string[] {
    return this.roomIds;
  }

  isControlRoom(roomId: string): boolean {
    return this.roomIds.includes(roomId);
  }

  submit(event: MatrixEvent): void {
    const task = this.handleEvent(event)
      .catch((err) => this.deps.log?.(`control-room error: ${String(err)}`))
      .finally(() => this.inflight.delete(task));
    this.inflight.add(task);
  }

  async settle(): Promise<void> {
    await Promise.all([...this.inflight]);
  }

  /**
   * Post an `m.notice` into every control room as the AS bot (NOTICE-1). Used for
   * bridge-initiated operator alerts — e.g. a G.1 step-4a capped/banned re-invite
   * (M7) — not just command feedback. Fire-and-tracked like {@link submit}; a
   * no-op when no control room is configured or provisioned.
   */
  broadcastNotice(body: string): void {
    if (this.roomIds.length === 0) return;
    const rooms = [...this.roomIds];
    const task = (async () => {
      for (const roomId of rooms) {
        await this.deps.client.sendEvent(
          roomId,
          this.deps.botUserId,
          "m.room.message",
          { msgtype: "m.notice", body },
        );
      }
    })()
      .catch((err) => this.deps.log?.(`control-room broadcast error: ${String(err)}`))
      .finally(() => this.inflight.delete(task));
    this.inflight.add(task);
  }

  /** The authz config actually applied (configured ids + any provisioned room). */
  private effectiveAuthz(): ControlRoomAuthz {
    return { ...this.deps.authz, controlRoomIds: this.roomIds };
  }

  private async handleEvent(event: MatrixEvent): Promise<void> {
    const text = body(event);
    if (text === undefined) return;
    // Ignore non-command chatter in the control room: no reply, no loop (G.3).
    if (parseControlCommand(text) === null) return;

    const pl = await this.deps.client.getPowerLevels(event.roomId);
    const ctx: ControlCommandContext = {
      roomId: event.roomId,
      sender: event.sender,
      senderPl: powerLevelFor(pl, event.sender),
    };

    const deps: ControlRoomDeps = {
      authz: this.effectiveAuthz(),
      getHealth: () => this.deps.getHealth(),
      listPortals: () => this.deps.listPortals(),
      retryFailed: () => this.deps.retryFailed(),
      onUnauthorized: (c: ControlCommandContext, cmd: ParsedCommand, reason: AuthzDenyReason) => {
        this.deps.metrics?.controlRoomUnauthorized(reason);
        this.deps.log?.(
          `unauthorized control command rejected: !${cmd.name} sender=${c.sender} room=${c.roomId} reason=${reason}`,
        );
      },
    };
    if (this.deps.login) deps.login = this.deps.login;

    const notice = handleControlCommand(text, ctx, deps);
    if (!notice) return;
    await this.deps.client.sendEvent(event.roomId, this.deps.botUserId, "m.room.message", {
      msgtype: notice.msgtype,
      body: notice.body,
    });
  }
}
