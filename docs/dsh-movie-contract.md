# DSH-Movie consumer contract

> **Status: stub.** Finalized at **M1** (DESIGN.md Part J nuance 4). Mirror the
> agreed surface into `dsh_movie`'s dsh-matrix-chat docs.

The bridges are **Matrix-only and platform-agnostic** from DSH-Movie's point of
view. DSH-Movie consumes portal rooms under these rules:

1. **Ignore `m.notice`.** Bridge status/system messages are `msgtype: m.notice`;
   consumers must NOT treat them as user input (AMSS `NOTICE-*`).
2. **Backfill is non-actionable.** Historical messages replayed on portal creation
   are marked non-actionable; do not re-trigger workflows on them (`BACKFILL-*`).
3. **Auto-accept invites.** The bridge bot invites DSH-Movie's Matrix user to new
   portal rooms; the consumer auto-accepts (operator MXIDs are a deployment-time
   parameter - DESIGN.md E.2).
4. **Portal-state is a hint, not routing truth.** `im.matrix_china.portal`
   (schema: DESIGN.md E.2) is a best-effort marker; the bridge routes by
   `matrix_room_id` <-> its own SQLite `portal_rooms`, never by trusting the event
   (`PORTAL-STATE-*`).

_DSH-Movie runs no IM logic; the bridges run no AI/workflow/video logic._
