# `matrix-china-im` — Cross-Platform Hub Relay (design02)

> **Status: proposal / draft (pre-implementation).** This document is the
> implementation plan for a **new, separate Matrix-side component** — the
> **Cross-Platform Hub Relay** — that merges the three per-platform portal rooms
> into one shared Matrix "hub" room. It is **not** part of the frozen v1 system
> design ([`design01.md`](design01.md)); it builds *on top of* the three bridges
> without changing their protocol. Nothing here is implemented yet.

## Terminology

The proposed component is a **Cross-Platform Hub Relay** (short: **Hub Relay**).

In Matrix ecosystem vocabulary, a **portal** mirrors one remote chat into one new
Matrix room (what the three bridges already do), while connecting *existing*
Matrix rooms to each other is called **plumbing**. The Hub Relay is therefore a
**plumbing/relay orchestrator**: it fans portal-room events *in* to one hub room
and fans hub-room replies *out* to the correct portal room. Synonyms used
interchangeably below: *orchestrator*, *relay*, *hub bot*.

---

## Part 0. Purpose, scope, and relationship to design01

- **Problem.** Each bridge mirrors exactly one remote conversation into one
  portal room owned by that bridge. There is deliberately **no single
  tri-platform room** (`design01.md` Part J; `usage.md` §2). Operators who want
  one room where WeChat + WeCom + DingTalk traffic is visible and replyable need
  an additional component.
- **Solution.** A standalone Matrix-side **Hub Relay** bot that joins the portal
  rooms, mirrors their messages into one hub room with clear
  `Platform / Sender` attribution, and routes hub replies back to the correct
  portal.
- **Hard constraint.** The three bridges stay **independent** of the Hub Relay
  and of DSH-Movie. DSH-Movie, if present, is an **ordinary hub participant** —
  never special-cased in routing.
- **Non-goals for this document.** Re-implementing any bridge behaviour; changing
  the IM protocol; multi-host deployment (the whole system is single-host
  loopback per `design01.md` Part N).

---

## Part A. Grounding — what the bridges already provide

The Hub Relay reuses the following **existing, tested** capabilities. File
references are to `matrix-china-im`.

| Capability | Where it lives | Reuse for Hub Relay |
|---|---|---|
| Portal identity `(platform, remote_conversation_id) → matrix_room_id` | `packages/core/src/store.ts`, `packages/core/src/sqlite-store.ts` (`portal_rooms`) | Read-only; each bridge keeps its own DB |
| Portal hint state event `im.matrix_china.portal` (`platform`, `remote_conversation_id`, `is_group`, `bridge_version`) — **never routing truth** (PORTAL-STATE-1) | `packages/core/src/consumer-semantics.ts` (`PORTAL_STATE_EVENT_TYPE`, `interpretPortalState`) | Discovery hint only |
| **Echo filter: any non-own sender is relayed to the IM platform** | `packages/core/src/matrix/appservice.ts` (`isOwnSender`, `processTransaction`) | **The key enabler** for hub→portal |
| Auto-invite roster (`OPERATOR_MXIDS`, `DSH_BOT_MXIDS`, PL 50) | `packages/core/src/membership.ts` (`MembershipReconciler`) | Add Hub Relay MXID → auto-invited to every portal |
| Consumer relay filter `decideRelay` (relayable msgtypes; skip `m.notice` / backfill / stale / empty) | `packages/core/src/consumer-semantics.ts` | Reuse verbatim for portal→hub admission |
| Sender attribution `[name]: body` | `packages/core/src/sender-prefix.ts` (`resolveSenderDisplayName`, `formatOutbound`) | Extend to `Platform / Name` (see Part K) |
| Media caps (25 MB, mime allow-list), failure notice `im.matrix_china.media_error` | `packages/core/src/media.ts` | Reference values for hub media policy |
| Dedup `(platform, remote_message_id, direction)` TTL 24 h; sha256 idempotency key | `packages/core/src/dedup.ts` | Mirror the pattern, keyed on Matrix `event_id` |
| FIFO outbox retry/backoff/breaker (5 attempts, 500 ms→60 s, breaker 5/30 s) | `packages/core/src/outbox.ts` | Mirror for hub-side sends |
| Reply mapping `m.in_reply_to` + `event_mapping` (remote↔matrix event id) | `packages/core/src/relates.ts`, `store.ts` | Hub Relay needs its **own** hub-side event map |
| pid-file single-instance lock | `packages/core/src/pid-file.ts` | Reuse for single-instance enforcement |
| Prometheus metrics + `/health` | `packages/core/src/metrics.ts`, `health.ts` | Mirror the observability surface |
| `MatrixClient` = create/state/media/profile/member **sends + reads** | `packages/core/src/matrix/client.ts` | **No `/sync` receive path** (see Part B) |

---

## Part B. The decisive finding: no client `/sync`, and the echo-filter enabler

Two facts from the source drive the entire architecture:

1. **There is no client-side `/sync` loop anywhere in the repo.** The bridges
   receive events only via **Application Service transaction push**
   (`PUT /transactions/{txnId}` → `appservice.ts` `processTransaction`) against
   their **exclusive** ghost/alias namespaces (`registration.ts`). Portal rooms
   carry **no reserved alias** and their room ids are **not** in any `rooms`
   namespace, so a *second* Application Service **cannot** get portal events
   pushed to it. ⇒ The Hub Relay **must** read portals as an ordinary joined
   member over the **Client-Server API `/sync`**. This `/sync` code is **net-new**.

2. **The echo filter forwards any non-own sender.** `isOwnSender` returns true
   only for the bridge's own AS bot or a ghost in its `@<prefix>_*` namespace;
   every other `m.room.message` in a portal is relayed to the IM platform. ⇒ A
   Hub Relay bot posting into a portal is relayed to WeChat/WeCom/DingTalk **with
   no bridge change** — exactly like a human operator or DSH-Movie replying today.

**Consequence:** the MVP is expected to require **no bridge protocol changes** —
only a **config** addition (the Hub Relay MXID in `OPERATOR_MXIDS`). This must be
**verified by a spike** (Part P) before implementation is committed, because two
desired behaviours are **not** observable without bridge changes:
sender identity (Part K) and IM delivery confirmation (Part L).

---

## Part C. Architecture decision

**Chosen: a standalone Client-Server bot (single instance, same host).**

| Option | Complexity | Ops cost | Failure modes | Self-hosted fit |
|---|---|---|---|---|
| **A. Standalone CS-API bot** ✅ | Medium (must build `/sync`; rest is reuse) | Low (one Node process + systemd unit + one bot token) | Token expiry; sync gap on restart; single instance | **Best** |
| B. New Application Service | High — and it *still* cannot receive portal events (Part B) | High (a 4th AS to register/monitor) | Namespace conflicts; no portal push | Poor |
| C. Reuse a bridge's AS-bot identity | High — cross-platform authority problem; couples lifecycles | Medium | Identity/PL confusion; one bridge restart kills the hub | Poor |
| D. Plugin inside one bridge | Low LOC but violates bridge independence | Low process count | One bridge crash takes down all hubbing | Poor |

**Layering (three independent layers):**
1. **Portal connector** — `/sync`, membership, event normalization.
2. **Hub router** — portal↔hub mapping, target selection, attribution.
3. **Delivery layer** — outbound queue, retries, dedup, media handling.

DSH-Movie remains an ordinary Matrix participant in the hub; it is **not**
hard-coded into the router.

---

## Part D. Room & identity model

- **Hub creation.** The Hub Relay creates one hub room via the CS API with
  `preset: private_chat`, invite-only, **encryption OFF** (so portal MXC URIs can
  be reused without re-upload — Part F). Emit a custom state event
  `im.matrix_china.hub` listing associated portals.
- **Portal discovery / association.**
  1. **Auto-invite (primary):** Hub Relay MXID in `OPERATOR_MXIDS` ⇒ invited to
     every portal; on `/sync` it reads the join + the `im.matrix_china.portal`
     hint to learn `(platform, remote_conversation_id, is_group)`.
  2. **Explicit config (MVP):** a static `portal → hub` map (deterministic).
- **Team / workspace grouping.** The hub state event holds a list of
  `{platform, remote_conversation_id, portal_room_id}`; the Hub Relay DB table
  `hub_portals(hub_room_id, portal_room_id, platform, remote_conversation_id)`.
- **Hub → correct portal routing.** MVP: a hub message that is `m.in_reply_to`
  (or in a thread rooted at) a previously-mirrored portal event resolves via the
  `hub_event → portal_room_id` map. See Part H for the narrowed MVP routing rule.
- **Remote users in the hub.** MVP = **attributed text** (`WeChat / Alice: …`)
  posted by the single Hub Relay bot. **Not** Matrix ghosts — ghosting remote
  users into the hub would require impersonating `@wx_*` users the relay does not
  own (impossible over the CS API). Native ghosts are a non-MVP option requiring
  bridge cooperation.
- **Private vs group.** From the portal hint `is_group`; stored per portal.
  **Private chats are NOT merged into a team hub by default** (privacy; Part Q).
- **Leave / removal / block.** If the relay is kicked from a portal,
  `MembershipReconciler` re-invites it (operators capped at 3 attempts / 10-min
  cooldown). A blocked-at-IM user simply produces no traffic (invisible to
  Matrix); treat as "no events".

---

## Part E. Message flows

**Inbound (IM → hub), e.g. WeChat:**
1. WeChat user sends → Rust bridge (`:9001`) → ghost `@wx_<id>` emits
   `m.room.message` into the WeChat portal.
2. Hub Relay `/sync` receives it; runs `decideRelay` (skip `m.notice`, backfill
   marker, non-relayable msgtype, stale, empty).
3. Hub Relay resolves display name (portal ghost profile) + platform, formats
   `WeChat / Alice: body`, sends into the hub as the relay bot, and records
   `hub_event_id ↔ portal_event_id ↔ portal_room_id ↔ platform ↔ remote_conversation_id`.

**Outbound (hub → IM), e.g. a Matrix user replies:**
1. Matrix user replies in the hub (`m.in_reply_to` a mirrored event).
2. Hub Relay maps the reference → `portal_room_id`; re-formats the body with the
   **hub author's** name; sends `m.room.message` into the WeChat portal as the
   relay bot.
3. WeChat bridge: `isOwnSender=false` → `MatrixToRemoteHandler.map`
   (`packages/core/src/matrix/pipeline.ts`) → adapter → WeChat. The bridge dedups
   the IM echo via `isOwnEcho` (DEDUP-2), so it does **not** re-emit into the
   portal — the loop is broken at the bridge.

**WeCom / DingTalk:** identical, substituting the TS bridge (`:9002` WeCom
websocket / `:9003` DingTalk stream) and ghosts `@wc_*` / `@dt_*`. Note
**DingTalk advertises `replies:false`** (no first-class reply-to) — quote context
to DingTalk must be **flattened into body text**; **WeCom `replies:true`** can
carry native reply-to.

---

## Part F. Media & reply handling

- **MXC reuse vs re-upload (decisive).** All portals and the hub are on the
  **same single Synapse**, and portals are **unencrypted**. Matrix media
  (`mxc://`) is keyed by an opaque media id and is **not room-membership
  access-controlled**, so with an **unencrypted hub** the relay copies the
  `mxc://` URI straight into the hub event — **no download/re-upload**. The
  bridge itself already fetches MXC cross-context (`pipeline.ts` `map()` calls
  `downloadMedia`), proving same-HS MXC fetch works.
- **Encrypted / federated hub (non-MVP).** Encryption or a remote homeserver
  breaks MXC reuse ⇒ the relay must `downloadMedia` → re-upload → encrypt. Mark
  this mode **experimental**; implement re-upload **before** claiming full media
  support.
- **Limits/formats.** Mirror the bridges' 25 MB cap and mime allow-list
  (`media.ts`). Voice (SILK→OGG) is already transcoded by the bridge before it
  reaches the portal, so the hub sees standard `m.audio`.
- **Missing/expired/failed media.** The bridge emits an `m.notice` with
  `im.matrix_china.media_error`; `decideRelay` skips `m.notice`, so the hub stays
  clean. Optionally surface a lightweight "media unavailable" system line.
- **Replies/quotes.** Portal-side `m.in_reply_to` references a *portal* event id;
  the relay rewrites it to the corresponding *hub* event id via its map. If
  unmapped, fall back to an attribution line (`relates.ts` `quoteFallbackLine`).
  **MVP may intentionally flatten quotes to text.**

**MVP media decision:** text first; **media marked experimental**; verify MXC
access once against a real Synapse (Part P); implement re-upload before claiming
full media support.

---

## Part G. Deduplication & loop prevention

| Risk | Defense | Key |
|---|---|---|
| Relay re-forwarding its own hub posts | Ignore events where `sender == relay bot MXID` | bot MXID |
| Bridge echo of a relay reply bouncing back | Already handled by bridge DEDUP-2 (`isOwnEcho`); relay additionally stores the hub `event_id` **before** posting to the portal and suppresses the correlated echo | **durable outbound correlation id** |
| Backfill/historical floods | Skip `im.matrix_china.backfill:true` (BACKFILL_MARKER) + stale-by-`origin_server_ts` rule in `decideRelay` | state marker + ts |
| Repeated `/sync` redelivery | Idempotent upsert keyed on portal `event_id` | `event_id` |
| Retried hub sends | FIFO outbox + sha256 idempotency key (mirror DEDUP-4) | `sha256(hub+portal_event_id)` |
| Multiple relay instances | **Single instance only**, enforced with a `pid-file` lock | OS pid lock |
| Other bots in the hub | Config allow-list of hub senders to relay; ignore unknown bots by default | sender allow-list |
| A user manually copying the attribution format | Do not parse attribution for routing; route only by `event_id` correlation + reply reference | — |

**Principle:** use a **durable outbound correlation id**, not sender identity
alone. Store the hub `event_id` before sending to the portal; suppress the
matching echo on arrival.

---

## Part H. Routing & configuration

**Already exists (config-only reuse):**
- Portal auto-invite: `OPERATOR_MXIDS` / `DSH_BOT_MXIDS`, `OPERATOR_POWER_LEVEL`
  (`membership.ts`).
- Portal hint: `im.matrix_china.portal` state.
- Relay filter constants: `RELAYABLE_MSGTYPES`.

**Must be added (new Hub Relay config):**
```yaml
hub_room_ids: ["!hub:dom"]            # MVP: exactly one hub
mode: bidirectional                   # bidirectional | reply_only | read_only
portals:                              # MVP: manual map, one per platform
  - portal_room_id: "!aaa:dom"
    platform: wechat_personal
    hub_room_id: "!hub:dom"
  - portal_room_id: "!bbb:dom"
    platform: wecom
    hub_room_id: "!hub:dom"
  - portal_room_id: "!ccc:dom"
    platform: dingtalk
    hub_room_id: "!hub:dom"
discovery: manual                     # manual (MVP) | auto_invite (later)
attribution_format: "{platform} / {name}"
default_target_per_platform: true     # MVP routing rule (see below)
allowed_hub_senders: ["@alice:dom"]   # relay allow-list; ignore unknown bots
media: { max_bytes: 26214400, reuse_mxc: true, experimental: true }
instance_lock: /run/hub-relay.pid
```

**MVP routing rule (narrowed per review):** exactly **one hub per team** and
**one portal per platform**. With one portal per platform, a hub message can be
routed by:
1. `m.in_reply_to` / thread → the mirrored portal event's platform, else
2. an explicit target (slash-command or per-message metadata), else
3. a configured **default target** for the hub.

**Multiple conversations per platform are explicitly out of MVP scope** — they
require a stronger routing model (thread-based routing, command target selection,
per-message metadata, or one hub room per conversation). Do **not** extend to
multi-portal-per-platform until that model exists.

---

## Part I. Durable state model

The Hub Relay must **not** rely on in-memory state. Persist (SQLite, mirroring
the `store.ts` / `sqlite-store.ts` patterns):

```text
sync_state(next_batch, since_ts)                 -- /sync resume
seen_events(event_id PK, seen_at)                -- dedup, TTL prune
hub_map(portal_event_id, hub_event_id,
        portal_room_id, hub_room_id,
        platform, remote_conversation_id)         -- inbound correlation
outbound_map(hub_event_id PK, portal_room_id,
        original_hub_sender, original_hub_event_id,
        correlation_id, outbound_remote_message_id,
        state, attempts, next_attempt_at)         -- outbound + retry state
hub_portals(hub_room_id, portal_room_id,
        platform, remote_conversation_id)         -- team grouping
dead_letter(id, payload, reason, failed_at)       -- terminal failures
```

**Delivery-state machine (per outbound message):** `queued → posted_to_portal →
echo_suppressed | failed_retriable | failed_terminal → dead_letter`. Note the
limitation in Part L: the relay can only assert `posted_to_portal` (Synapse
accepted the send), **not** IM delivery.

---

## Part J. Failure handling & observability

| Condition | Behaviour |
|---|---|
| Portal room unavailable / left | Mark portal `degraded`; hub system notice; keep retrying join via auto-invite |
| Bridge offline | Portal goes quiet; hub shows "`<platform>` bridge offline" after a staleness timeout; no crash |
| Remote send fails | Bridge retries via its own outbox (5 attempts, breaker 5/30 s); **terminal failure is NOT surfaced to the portal** (Part L) |
| Media download/upload fails | Skip with a "media unavailable" hub line; log the `im.matrix_china.media_error` code |
| Relay restart | Resume from persisted `next_batch` + `seen_events`; idempotent, no re-forward. MVP accepts a small initial-sync gap |
| Unknown portal in hub | Ignore + WARN log; never route |
| Portal removed from hub | Drop from `hub_portals`; stop forwarding; optional hub notice |
| Unroutable hub message | React/notice "couldn't route — reply to a specific message"; never guess-send |
| Sync-token corruption/expiry | Detect, fall back to a bounded initial sync, re-persist `next_batch` |

**Minimum observability** (reuse `metrics.ts` / `health.ts` patterns): counters
`hub_forwarded_total{platform}`, `hub_route_failed_total{reason}`,
`hub_dedup_skipped_total`, `hub_outbound_terminal_total`; gauge
`hub_sync_lag_seconds`; `/healthz`. Structured logs per relay with
`portal_event_id` / `hub_event_id` / `correlation_id` (ids only, never secrets —
mirror `design01.md` I.3).

---

## Part K. Known limitation — sender identity (body attribution & double-prefix)

Because the relay posts into a portal under a **single bot identity**, the bridge
attributes the message to the **relay bot**, not the original hub author. Two
code-grounded consequences:

1. The bridge resolves attribution from **`event.sender`** (`pipeline.ts` `map()`
   → `resolveSenderDisplayName`), i.e. the relay bot's MXID.
2. For a **group** portal with `senderPrefix` enabled, the adapter applies
   `formatOutbound` ⇒ `[<name>]: <body>` (fixture:
   `packages/core/test/fixtures/sender-prefix/basic.json`). Since the MVP is one
   **group** per platform, if the relay *also* embeds `[Alice]:` in the body the
   IM platform receives a **double prefix**:
   ```
   [HubRelayBot]: [Alice]: Hello from the hub
   ```

**Decision required (Part Q):** choose one —
(a) relay sets its bot display-name to neutral/empty and relies on body
attribution; (b) disable `senderPrefix` in the bridge config (affects human
operators too); (c) accept bot-level attribution and drop the body prefix.

**Limitation to document publicly:** the original author is **not** a real IM
user; mentions may not resolve; the IM platform may still show the bot as sender.
This is acceptable for an MVP but **must not** be presented as native multi-user
participation. Native per-message sender identity would require **bridge
changes** (per-message ghost impersonation / sender mapping across all three
adapters) — out of MVP scope.

---

## Part L. Known limitation — IM delivery is not observable

The relay can confirm *"I posted into the portal and Synapse accepted it"*, but
**not** *"WeChat/WeCom/DingTalk received it"*:

- `outbox.ts` `drain()` drops terminal failures **silently** (`outboxRemove`;
  comment: *"terminal: clean reject surfaces via caller"*). **No `m.notice`** is
  emitted into the portal on a permanent IM-send failure.
- Retry/exhaustion state lives in each bridge's **private** SQLite `outbox`
  table, not exposed cross-process.
- Only media failures (`im.matrix_china.media_error`) and control-room re-invite
  alerts (NOTICE-1) are portal/hub-visible.

**Consequence:** true delivery receipts would require a **bridge change** (e.g. a
delivery-receipt state event). This is the strongest reason the "no bridge
changes" claim is **"expected, gated on a spike"**, not a settled fact.

---

## Part M. Test plan

- **Unit (Hub Relay):** routing (hub-reply→portal resolution), attribution
  formatting, dedup, loop prevention (own-sender + correlation-id suppression),
  `decideRelay` reuse. Reuse the existing JSON-fixture + in-memory
  `FakeMatrixClient` harness (`packages/core/test/fixtures/`,
  `conformance.extra.test.ts` style).
- **Offline contract tests:** drive portal→hub with recorded portal events;
  assert hub output; mirror `dsh-movie-contract.test.ts` / `consumer-semantics.test.ts`.
- **Integration (Synapse):** extend the `e2e-mirror.test.ts` harness — real hub +
  one fake portal; assert round-trip, dedup, and restart resume.
- **Manual per platform:** WeChat (QR login, experimental gate), WeCom
  (websocket, reply-to supported), DingTalk (stream, reply-to **unsupported**).
- **Failure-injection / real-ordering tests (most important):**
  - relay restart during an outbound send;
  - bridge restart while messages are in the outbox;
  - duplicate `/sync` delivery; missing/corrupt sync token;
  - kicked from a portal and re-invited;
  - portal removed from the hub; unknown portal in hub;
  - unsupported message types; expired media;
  - personal-WeChat backfill + stale history;
  - two relay instances accidentally running (pid-lock must prevent);
  - a user manually copying the attribution format.

---

## Part N. Milestones & workload

| Milestone | Objective | Modules | matrix-china-im change? | Risks | Acceptance | Est. |
|---|---|---|---|---|---|---|
| **M0 Scaffold** | New package, config loader, SQLite store, pid-lock, `/sync` skeleton | new `hub-relay/` | **None** (env config only) | `/sync` is net-new | Bot joins a portal, logs events | 3–4 d |
| **M1 Portal→hub (text)** | Forward relayable text into hub with `Platform / Name`; dedup by `event_id`; skip backfill/notice | reuse `decideRelay`, `sender-prefix` | None | Attribution collisions (Part K) | WeChat text appears in hub, no dupes | 3–4 d |
| **M2 Hub→portal (text reply)** | Route hub reply to correct portal; body-embed author; correlation-id loop suppression; durable `outbound_map` | reuse outbox pattern | None | Routing ambiguity; double-prefix | Hub reply reaches all three platforms | 4–5 d |
| **M3 Media (MXC reuse)** | Copy MXC into unencrypted hub; caps; failure notice; **experimental** flag | reuse `media.ts` | None | Encrypted-hub incompatibility | Image/voice/file round-trips | 3–4 d |
| **M4 Replies/quotes** | Map portal↔hub event ids for `m.in_reply_to`; DingTalk flattening | reuse `relates.ts` | None | Unmapped refs | Reply context preserved/flattened | 3–4 d |
| **M5 Auto-discovery + multi-portal** | Auto-associate via portal hint + auto-invite; multiple portals per hub; explicit routing model | membership env config | **Config only** | Hint is non-authoritative; routing | New portal auto-joins; routing unambiguous | 4–5 d |
| **M6 Observability + hardening** | Metrics, `/healthz`, restart resume, dead-letter, failure notices, full test suite | reuse `metrics.ts`/`health.ts` | None | Sync-gap on restart | Dashboards + integration tests green | 4–5 d |

**Totals.** MVP (M0–M2, plus the durable state of Part I and the restart/dedup
hardening the review requires) ≈ **13–15 developer-days (~3 weeks)** for one
engineer. Full feature set (M0–M6) ≈ **25–31 developer-days (~6 weeks)**.

---

## Part O. The smallest useful MVP (approved scope)

- **One** team hub room.
- **One** WeChat group, **one** WeCom group, **one** DingTalk group.
- **Text messages only** (media experimental / off).
- **Manual** portal→hub configuration.
- **Bidirectional** relay.
- **Attributed author names in message bodies** (Part K limitation documented).
- **Reply-to-based routing** with a per-platform default target.
- **Durable** event/outbound mapping (Part I) — survives restart.
- **Single** relay instance (pid-lock).
- **No** media, **no** auto-discovery, **no** multi-team, **no**
  multi-conversation-per-platform.

This avoids claiming general cross-platform collaboration before the routing and
identity problems are solved.

---

## Part P. Spike gate (must pass before implementation)

A small, time-boxed technical spike that **gates** the build:

1. Create a portal room through a bridge.
2. Add the relay bot MXID to `OPERATOR_MXIDS`; confirm it is auto-invited.
3. Send a message from the relay bot into the portal.
4. Confirm the bridge forwards it to the IM platform.
5. Observe whether/how the bridge echoes it back (and at what sender name —
   confirms the Part K double-prefix behaviour).
6. Verify `/sync` receives the original inbound IM message.
7. Test whether an MXC from the portal is downloadable/visible in the hub
   (confirms Part F).
8. Test restart recovery and duplicate `/sync` delivery.

**If any behaviour differs from the assumptions above, the architecture and/or
workload must be revised before proceeding.**

---

## Part Q. Open decisions (settle before building)

1. **Hub = real Matrix room vs virtual?** → Recommend a **real room**.
2. **Remote users as ghosts vs attributed text?** → MVP **attributed text**.
3. **Body attribution acceptable, or invest in per-message ghost identity /
   native sender mapping (bridge changes)?** → MVP **body attribution**, clearly
   labelled as a limitation (Part K).
4. **Double-prefix resolution** (Part K): neutral bot display-name vs disable
   `senderPrefix` vs accept bot attribution.
5. **One hub with multiple conversations from the same platform?** → **Out of
   MVP**; requires explicit routing (thread / command / metadata / per-conversation hub).
6. **Merge private chats into a team hub?** → **No by default** (privacy).
7. **New repository vs a package inside matrix-china-im?** → Recommend a **new
   package/repo** to preserve bridge independence.
8. **DSH-Movie: ordinary hub participant vs special downstream?** → **Ordinary
   participant** (already generic via `decideRelay`).
9. **Hub encryption on/off?** → **Off** for MVP (enables MXC reuse); encryption
   forces the re-upload path.
10. **Delivery receipts** — accept "posted-to-portal only" (Part L), or add a
    bridge-side delivery-receipt event (bridge change)?

---

## Part R. Recommendation

Build **Option A — a standalone single-instance Client-Server "Hub Relay" bot**,
in a new package, that:

- joins portals via the existing `OPERATOR_MXIDS` auto-invite (**config-only,
  zero bridge code changes expected** — gated on the Part P spike);
- runs a **net-new** `/sync` loop with durable `next_batch` recovery;
- forwards **text only**, one hub, one group per platform, **manual mapping**;
- attributes as `Platform / Name`, with the Part K double-prefix resolved;
- routes hub replies by `m.in_reply_to` (+ per-platform default target);
- dedups on Matrix `event_id` **plus** a durable outbound correlation id;
- reuses `decideRelay`, `sender-prefix`, the `outbox` retry/backoff design, the
  `pid-file` lock, and the `metrics`/`health` patterns.

Defer media, quotes, auto-discovery, multi-team, encrypted hubs, and delivery
receipts to M3–M6 / post-MVP.

**Effort:** ~**3 developer-weeks** for the MVP; ~**6 developer-weeks** for the
full bidirectional, media-and-reply, auto-discovering, observable Hub Relay. The
bridges are expected to require **no protocol changes** — only an env-config
addition — because the echo-filter already relays any non-own sender and the
consumer contract is already consumer-agnostic. The genuinely new capability that
does **not** exist anywhere in the repo today is the **client-side `/sync`
receive loop**; everything else is reuse or mirroring of existing, tested
patterns. The two honest limitations to publish are **sender identity** (Part K)
and **IM-delivery observability** (Part L).
