# DSH-Movie consumer contract (normative)

> **Status: finalized at M7** (design01.md Part J nuance 4 / G.6 #6). This is the
> normative list of everything the **DSH-Movie consumer** owes the bridges. It is
> **two-sided**: mirrored into `dsh_movie`'s own `dsh-matrix-chat` plugin docs, and
> proven by a bridge-side stub-responder contract-test **and** a real-consumer
> contract-test in `dsh_movie` — both driven by the **same golden vectors** under
> `packages/core/test/fixtures/{backfill,notice,portal-state}` (AMSS
> `BACKFILL-*` / `NOTICE-*` / `PORTAL-STATE-*`).

## The invariant (design01.md Part J, D6)

From DSH-Movie's perspective there is **only Matrix**. DSH-Movie connects to the
local Synapse via the `dsh-matrix-chat` bot, is auto-invited to portal rooms,
reads the canonical event graph, and replies into rooms. It contains **zero**
WeChat/WeCom/DingTalk code and **never branches on platform**. Adding, removing,
or upgrading a bridge never touches DSH-Movie.

DSH-Movie **sees** (all Matrix-native): rooms, users (ghosts + humans),
`m.room.message`, media as `m.image` / `m.video` / `m.audio` / `m.file` with
`mxc://` URIs, and replies as `m.relates_to`. It **does**: join invited portals,
read history/quotes/media, and post replies. The owning bridge forwards
DSH-Movie's room messages to the remote IM (bridge-side echo filtering forwards
the DSH-Movie bot + humans and skips its own ghosts/AS-bot).

## The four consumer obligations

### 1. Ignore all `m.notice` — never an actionable turn (`NOTICE-*`)

Every bridge-generated system/placeholder message uses `msgtype: "m.notice"`
(**NOTICE-1**): media-error placeholders (F.3), back-pressure / rate-limit
notices, and control-room `!status` feedback. The consumer **MUST** ignore all
`m.notice` events and never treat them as user input (**NOTICE-2**). Together
NOTICE-1/2 prevent bot↔bot and bridge↔bridge feedback loops (**NOTICE-3**) — a
bridge never emits actionable `m.text` for a system condition, and the consumer
never answers an `m.notice`.

### 2. Backfill is delivered-but-never-a-turn (`BACKFILL-*`)

Historical messages replayed into a portal carry the content marker
**`"im.matrix_china.backfill": true`** (**BACKFILL-1**) and use historical
`origin_server_ts` (**BACKFILL-3**). The consumer **MUST** treat them as
history/context only — readable, but **never** an actionable turn: do not
re-trigger a workflow or generate a reply (**BACKFILL-2**).

**Freshness-gate fallback (**BACKFILL-4**):** if the marker is absent or stripped,
the consumer **MUST** still ignore any event whose `origin_server_ts` predates the
bot's own join into the room:

```ts
const joinedAt = instance
  .getRoom(roomId)
  ?.getMember(config.botUserId)
  ?.events?.member?.getOriginServerTs();
if (joinedAt !== undefined && event.origin_server_ts < joinedAt) return; // stale
```

> The default-off `backfill_on_create` **producer** (the emit path that would
> stamp historical events) is **deferred**; the marker + the consumer-side
> decision + the fixtures are built now, so a future producer is drop-in.

### 3. Auto-accept invitations from a bridge AS bot (Part J "Does")

The bridge AS bot (e.g. `@matrix-china-wechat:localhost`) invites DSH-Movie's
Matrix user to new portal rooms. An invite only sets `invite` membership state, so
the consumer **MUST auto-accept invitations from a bridge AS bot** and join. Without
auto-join, the **G.1 step-4a** re-invite cannot restore continuity after an
accidental leave: on every inbound for an existing portal the owning bridge diffs
the desired roster (`auto_invite_users`) against the room's current members and
re-invites the DSH-Movie bot **without cap** until it rejoins (human operators are
re-invited with a bounded backoff; a **banned** member is never re-invited). The
consumer must therefore join on invite for that self-heal to work.

### 4. Portal-state is a hint, not routing truth (`PORTAL-STATE-*`)

The `im.matrix_china.portal` state event (`state_key: ""`, one per room; schema:
design01.md E.2) is a **best-effort hint**, **NOT** routing truth (**PORTAL-STATE-1**).
The bridge routes by its own `matrix_room_id` ↔ `portal_rooms` bijection (ID-4) and
never by trusting this event. The consumer:

- **MAY** opportunistically read the `platform` field, but under
  `neutral_room_names` it is `null` (**PORTAL-STATE-2**, opacity mode);
- **MUST** define default behaviour for when the event is **absent or `null`**
  (neutrality mode, **PORTAL-STATE-3**) — mirroring works identically without any
  platform field, so DSH-Movie never *needs* to branch;
- **MUST** treat tampering/superseding by a non-bridge sender as degrade-safe
  (**PORTAL-STATE-4**): malformed fields fall back to `null`, and the bridge
  performs a bounded self-heal re-assert (the creator-MXID namespace is the
  tamper-resistant fallback). The hint is **never** authoritative.

When DSH-Movie does want to resolve "which platform is this portal?", the
authority order (most → least) is: (a) the `im.matrix_china.portal` `platform`;
(b) the portal's AS-bot/creator MXID namespace (`@matrix-china-<label>:`, always
present); (c) the ghost MXID prefix of bridged members (heuristic); (d) the
room-name prefix unless `neutral_room_names` is on. Per-message MXID parsing is
**not** the contract (bot/operator messages carry no prefix). Room **account data
is the wrong tool** — it is per-user private, not a shared room fact.

## The reference decision (normative order)

The consumer relay decision is defined once, in
[`packages/core/src/consumer-semantics.ts`](../../packages/core/src/consumer-semantics.ts)
(`decideRelay`), and asserted three ways against the same fixtures (TS core, Rust
`wechat-bridge`, and the `dsh_movie` consumer). The order is normative:

1. `type !== "m.room.message"` → **ignore** (never a turn; includes portal-state);
2. `im.matrix_china.backfill === true` → **ignore_backfill** (BACKFILL-1/2);
3. `msgtype === "m.notice"` → **ignore_notice** (NOTICE-2/3);
4. `msgtype` not in `{m.text, m.image, m.video, m.audio, m.file}` → **ignore_msgtype**;
5. `botJoinedAt` set **and** `origin_server_ts < botJoinedAt` → **ignore_stale** (BACKFILL-4);
6. `m.text` with an empty/whitespace body → **ignore_empty** (media may carry an empty caption);
7. otherwise → **relay** (an actionable turn).

## Proof harness (G.6 #6, two-sided)

| Side | Where | What it proves |
| --- | --- | --- |
| Bridge (stub responder) | `packages/core/test/dsh-movie-contract.test.ts` | A stub consumer obeying this contract replies **only** to actionable turns and stays silent for backfill / `m.notice` / tampered portal-state, over the shared fixtures. |
| Consumer (real) | `dsh_movie` `dsh-matrix-chat` contract-test | The **real** consumer applies the same rules to the **same** vectors — no spurious agent replies. |
| End-to-end mirror | `packages/core/test/e2e-mirror.test.ts` | The full bridge mirrors both directions offline (inbound provisioning + step-4a re-invite; outbound echo-filter forwarding DSH-Movie bot + humans, skipping own ghosts/AS-bot). |

A drift on either side fails CI, because both consume the identical golden
vectors in `packages/core/test/fixtures/{backfill,notice,portal-state}`.

---

_DSH-Movie runs no IM logic; the bridges run no AI/workflow/video logic. This doc
must be mirrored into `dsh_movie`'s `dsh-matrix-chat` plugin docs — a contract that
binds the consumer must live where its implementers see it (Part J nuance 4)._
