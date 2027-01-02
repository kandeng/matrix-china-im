# `matrix-china-im` — Cross-Platform Hub Relay (design02)

> **Status: approved implementation proposal — NOT yet a frozen specification.**
> **Cleared to start the Part P spike and M0 scaffolding now; the full M1–M6 MVP
> build remains gated on the spike passing (Part Z).**
> This document is the implementation plan for a **new, separate Matrix-side
> component** — the **Cross-Platform Hub Relay** — that merges the three
> per-platform portal rooms into one shared Matrix "hub" room. It is **not** part
> of the frozen v1 system design ([`design01.md`](design01.md)); it builds *on top
> of* the three bridges and is expected to require no bridge protocol change, but
> that expectation is **conditional on the Part P spike** and must not be treated
> as settled. Nothing here is implemented yet.
>
> **Revision 2** folds in design-review feedback: stricter (deterministic) MVP
> routing, an expanded outbound state machine, `/sync` recovery, sender
> allow-listing, event normalization / message lifecycle, hub lifecycle &
> migration, group-mention behaviour, richer observability, and a more
> conservative estimate. Parts S–W are the Rev-2 additions.
>
> **Revision 3** folds in a second design-review round: an ordered correlation
> ladder with an explicit never-silently-drop rule, a retry path separated from
> `/sync`, reply-to missing-reference handling, stricter hub-adoption validation,
> DB-loss anti-duplicate-forwarding rules, the double-prefix "may need bridge
> changes" caveat, expanded MXC-reuse spike checks, bridge-health signal
> precedence, allow-listing on every event path, personal-WeChat experimental
> caveats, and an explicit build-decision/sequencing section. Parts X–Y are the
> Rev-3 additions.
>
> **Revision 4** records the readiness verdict: the design is approved to **begin
> the spike and M0 scaffolding**, but the full MVP is **not** authorized until the
> spike passes. It adds concrete `/sync`-recovery spike simulations and four hard
> gates (Part P), a fail-closed hub-adoption acceptance table (Part T),
> per-milestone gating with M2 as a gated milestone (Part N), an expanded
> "must not promise" list (Part Y), and a readiness-verdict / gated-sequencing
> section (Part Z).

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

**Consequence (conditional, not a settled fact).** The MVP is *expected* to
require **no bridge protocol changes** — only a **config** addition (the Hub
Relay MXID in `OPERATOR_MXIDS`). This expectation is **gated on the Part P
spike**, which must confirm auto-invite, IM forwarding, echo shape/sender,
bridge-side echo dedup, full `/sync` visibility, echo-vs-own-outbound
distinguishability, and whether failed IM delivery yields any visible event. Two
desired behaviours are already known to be **unobservable without bridge
changes** — sender identity (Part K) and IM delivery confirmation (Part L). If any
spike check fails, the design may require bridge changes or a different outbound
correlation mechanism (Part G / Part I).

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

**MVP media decision:** **text-only — media is disabled in the MVP.** The MXC
reuse claim (not room-membership access-controlled) is *likely* true for Synapse's
media repository but is **unproven and configuration/deployment-dependent**.
Media stays disabled until the Part P spike verifies **all** of:

- a hub member **can download** a portal-uploaded media file;
- Synapse does **not** enforce media access by room membership in this
  deployment;
- the bridges apply **no restricted media-visibility policy** that would block it;
- the media **remains available** after the original portal event is redacted;
- **federation / a remote homeserver** does not change access;
- **encryption** would not make the `mxc://` URI unusable (the hub stays
  unencrypted for the MVP).

If media is later enabled, implement **download→re-upload** before claiming
reliable media support, and mark it experimental until then.

---

## Part G. Deduplication & loop prevention

| Risk | Defense | Key |
|---|---|---|
| Relay re-forwarding its own hub posts | Ignore events where `sender == relay bot MXID` | bot MXID |
| Bridge echo of a relay reply bouncing back | Bridge DEDUP-2 (`isOwnEcho`) suppresses the *IM-side* echo, but the relay must **not assume the echo carries the same `event_id`**. It stores a **durable outbound correlation id** before posting and suppresses the correlated portal event using any of: hub `event_id`, portal `event_id`, `remote_message_id`, the correlation id, a body hash, or (timestamp, sender) | **durable outbound correlation id** |
| Backfill/historical floods | Skip `im.matrix_china.backfill:true` (BACKFILL_MARKER) + stale-by-`origin_server_ts` rule in `decideRelay` | state marker + ts |
| Repeated `/sync` redelivery | Idempotent upsert keyed on portal `event_id` | `event_id` |
| Retried hub sends | FIFO outbox + sha256 idempotency key (mirror DEDUP-4) | `sha256(hub+portal_event_id)` |
| Multiple relay instances | **Single instance only**, enforced with a `pid-file` lock | OS pid lock |
| Other bots in the hub | Config allow-list of hub senders to relay; ignore unknown bots by default | sender allow-list |
| A user manually copying the attribution format | Do not parse attribution for routing; route only by `event_id` correlation + reply reference | — |

**Principle:** use a **durable outbound correlation id**, not sender identity
alone. Persist the correlation record *before* sending to the portal so it
survives a relay restart that happens before the echo arrives, and reconcile the
echo on arrival by correlation id. Correlation is harder than it looks — Synapse
may accept the send while the bridge later fails, the bridge may retry and emit a
**new** Matrix event, and the same event may be delivered by `/sync` more than
once. See the Part I state machine.

**Ordered correlation ladder (Rev-3).** A body hash + timestamp + sender is **not
unique enough** to classify an event as an echo on its own — two identical
messages in the same second, repeated automated messages, retries with slightly
different formatting, the same text with a different reply context, or
bridge-generated system messages that resemble user messages can all collide.
Match in this order and **stop at the first confident hit**:

1. **Explicit correlation metadata** the bridge echoes back (if the spike proves
   one exists).
2. **Remote message id** (`remote_message_id`) when available.
3. **Matrix `event_id`** of the relay's own portal send.
4. **Body hash + timestamp + sender** — a **low-confidence fallback only**.

**Never silently drop a real inbound message.** If step 4 yields **more than one**
candidate, or only a low-confidence match, **do not auto-suppress**: mark the
event `ambiguous`, log it with all candidate ids, and let it through. Losing a
genuine user message to avoid a rare echo is the wrong trade.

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
routing:
  mode: reply_to_only                 # MVP: strict, reply_to_only
  default_target: null                # disabled by default; explicit opt-in only
  reject_unroutable: true             # visible hub notice, never guess
allow_multiple_portals_per_platform: false   # refuse to start if violated (below)
allowed_hub_senders: ["@alice:dom"]   # explicit humans only; see Part U
allow_bots: false                     # DSH-Movie/other bots only if explicitly listed
media: { enabled: false }             # MVP text-only; see Part F
instance_lock: /run/hub-relay.pid
```

**MVP routing rule (strict / deterministic).** Routing ambiguity is the biggest
product risk, so the first version is deliberately **not permissive**:
- **Only explicit `m.in_reply_to` routing** is supported. A hub message is routed
  **only** when its reply reference resolves confidently to a mirrored portal
  event via `hub_map`.
- **No content guessing.** The relay never infers a platform from message text,
  attribution format, or heuristics.
- **Default target is an explicit user choice, disabled by default**
  (`routing.default_target: null`) — *not* an invisible fallback. When set, it
  applies only to messages with no resolvable reply reference and is clearly
  announced in the hub.
- **Unroutable messages are rejected with a visible hub notice**, never silently
  sent. The notice must tell the user to **reply to a message that was
  successfully mirrored** into the hub.
- Messages from senders not in the allow-list (Part U) are ignored + logged, not
  routed.

**Reply-to missing-reference cases (Rev-3).** Reply-to-only routing is
deterministic but will legitimately reject a reply when its `m.in_reply_to`
target is **not a mirrored portal event**, including when: the original was
**media / a notice / an unsupported type** and so was never relayed; the mapping
was **lost after DB recovery** (Part T); the reply targets an event from **before
the relay started**; the client used a **thread root** rather than a direct reply;
or the referenced event was **redacted or filtered**. All of these produce the
visible "reply to a mirrored message" notice — acceptable for the MVP.
**Thread-based routing** is a future improvement and must **not** be added until
the mapping and event lifecycle (Parts S, T) are stable.

**Multi-portal safety.** Exactly **one hub per team** and **one portal per
platform** in the MVP. If the config lists **two portals from the same platform**
for one hub, the relay **refuses to start** unless
`allow_multiple_portals_per_platform: true` *and* an explicit multi-portal routing
mode is configured. Multiple conversations per platform remain **out of MVP
scope** — they require thread-based routing / command target selection /
per-message metadata / one hub room per conversation.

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

**Delivery-state machine (per outbound message):** persisted in
`outbound_map.state`, with `correlation_id` linking hub event → portal send →
echo:

```text
queued
posted_to_portal      <- Synapse accepted the relay's send into the portal
accepted_by_bridge    <- optional; only if the bridge ever exposes a signal
delivered_to_im       <- NOT claimable in MVP (needs a bridge receipt; Part L)
failed_retriable      -> backoff -> queued
failed_terminal       -> dead_letter
echo_suppressed       <- correlated portal echo matched and dropped
```

**In the MVP the relay may only assert `posted_to_portal`** (or
`accepted_by_bridge` if a signal exists) and must **never** claim
`delivered_to_im` (Part L). Also persist a
`hub_state(hub_room_id, created_by, created_at, bot_token_id)` row so hub
creation is idempotent across restarts and DB-loss recovery (Part T).

**Separate the retry path from the `/sync` path (Rev-3).** The outbound retry
queue must be an **independent loop**, not driven by whether an echo has been
observed:

- The relay retries **only Matrix-API failures** (its own `sendEvent` into the
  portal was rejected or timed out). Once Synapse accepts the send, the relay
  moves to `posted_to_portal` and **stops retrying**.
- **Bridge-side IM failures remain owned by the bridge's own outbox.** The relay
  cannot observe the bridge's internal retry outcome, so it must **not** resend
  the same hub message merely because no echo has arrived.
- **Terminal bridge failures are recorded only if the bridge ever exposes them**
  (Part L); otherwise they stay invisible and the relay does not invent a state.
- A missing echo or a timeout must **never** trigger a re-send — that is exactly
  how duplicate messages reach WeChat / WeCom / DingTalk. Echo correlation
  (Part G) is for **suppression only**, never for retry.

---

## Part J. Failure handling & observability

| Condition | Behaviour |
|---|---|
| Portal room unavailable / left | Mark portal `degraded`; hub system notice; keep retrying join via auto-invite |
| Bridge offline vs IM disconnected | A quiet portal is ambiguous — the bridge process may be up while its IM connection is down. Prefer bridge `/health` / portal-state signals over a naive staleness timeout; only then show "`<platform>` bridge offline". No crash either way |
| Remote send fails | Bridge retries via its own outbox (5 attempts, breaker 5/30 s); **terminal failure is NOT surfaced to the portal** (Part L) |
| Media download/upload fails | Skip with a "media unavailable" hub line; log the `im.matrix_china.media_error` code |
| Relay restart | Resume from persisted `next_batch` + `seen_events`; idempotent, no re-forward. MVP accepts a small initial-sync gap |
| Unknown portal in hub | Ignore + WARN log; never route |
| Portal removed from hub | Drop from `hub_portals`; stop forwarding; optional hub notice |
| Unroutable hub message | React/notice "couldn't route — reply to a specific message"; never guess-send |
| Sync-token corruption/expiry, or an unrecoverable gap after downtime | Detect; fall back to a **bounded** initial sync and re-persist `next_batch`. If the gap cannot be recovered, **mark the portal `degraded`** and **do not replay old messages as new** (never re-fire them as commands); resume live-only from the new token |

**Minimum observability** (reuse `metrics.ts` / `health.ts` patterns). Emit
distinct signals per stage so a stuck message is diagnosable:
`portal_event_received`, `hub_event_sent`, `hub_reply_received`,
`portal_send_accepted`, `portal_send_failed`, `echo_suppressed`,
`routing_rejected`, `sync_gap`, `portal_membership_lost`, `dead_lettered` — as
counters `hub_*_total{platform,reason}` plus gauges `hub_sync_lag_seconds` and
`hub_portals_degraded`; `/healthz`. Structured logs per relay with
`portal_event_id` / `hub_event_id` / `correlation_id` (ids only, never secrets —
mirror `design01.md` I.3). See Part W for the full alerting list.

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

This is **not merely cosmetic**: double attribution degrades readability, can
break **group mention-gating** (Part V), complicates **reply parsing** and
**quote extraction**, and can confuse **deduplication** and the end-user
experience on WeChat / WeCom / DingTalk.

**Decision required (Part Q).** Preferred order:
(a) set the relay bot's display name to neutral/empty where the platform allows
and rely on body attribution; (b) avoid the bridge's sender prefix **for the
relay's own messages only** — but **do not globally disable `senderPrefix`**
without first checking whether the bridge supports **sender-specific or
message-specific** prefix control, because a global disable also changes human
operator messages; (c) if the bridge cannot avoid prefixing the relay bot,
**accept the double prefix or switch to a different attribution format** rather
than pretending the problem does not exist.

**This may not be solvable without bridge changes (Rev-3).** Option (a) can fail:
renaming the relay bot may **not** remove the bridge's prefix if the adapter uses
a **fixed sender label** or derives the name from a source other than the bot's
Matrix display name. The spike (Part P #4) must therefore inspect the **actual
IM-side text**, not the Matrix-side body. If the bridge always prepends
`[RelayBot]:`, the MVP should **not** add a second author prefix inside the body
— it should accept a single, less-attractive but honest format such as:

```
WeChat / Alice: Hello
```

with platform and author carried **once**, and no extra in-body prefix.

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

**Totals.** The 13–15 developer-day figure holds only under the strict MVP (Part
O) **and if the spike passes cleanly**. Reserve extra time for `/sync` recovery +
duplicate handling, outbound correlation + restart tests, double-prefix
resolution, routing-rejection UX, real-Synapse integration tests, and
platform-specific manual testing. **Conservative MVP estimate: 3–4 weeks for one
engineer, including the spike and hardening.** Full feature set (M0–M6) ≈
**25–31 developer-days (~6 weeks)** — but treat **6 weeks as not firm** until the
MVP spike is complete.

**The 3–4 week estimate assumes:** text only; one hub; one group per platform;
manual configuration; reply-to routing; no media; no auto-discovery; no delivery
receipts; no multi-portal routing. **Increase the estimate if the spike reveals
any of:**

- the bridge **cannot distinguish its own echo**;
- the bridge **always adds an unwanted sender prefix**;
- **group mention-gating blocks** relay messages;
- **failed IM delivery is invisible**;
- **`/sync` misses events or cannot resume cleanly**;
- the relay needs **bridge-side delivery receipts or sender impersonation**.

Each of these pushes work into the bridges (protocol changes) and breaks the
"config-only" assumption.

**Milestone gating (Rev-4).** M0 scaffolding and the spike-independent parts of
M1/M6 — package skeleton, config loader + validation, SQLite schema/migrations,
durable `sync_state` / `seen_events` / `hub_map` / `outbound_map`, a `/sync`
client with bounded initial sync, text-only inbound normalization, reply-to
routing, sender allow-list, pid-lock, metrics/health/logs, and offline fixtures +
unit tests — **may start immediately**, because they do not depend on the final
echo/delivery behaviour. **M2 (hub→portal send) is a gated milestone:** it must
**not** be declared complete until the spike verifies echo correlation, sender
attribution, and mention admission. M3–M5 stay deferred (Parts F, O).

---

## Part O. The smallest useful MVP (approved scope)

- **One** hub room.
- **One** WeChat group, **one** WeCom group, **one** DingTalk group.
- **Text messages only.**
- **Manual** portal configuration.
- **Explicit reply-to routing only**; optional default target **disabled by
  default**; no content guessing; unroutable messages rejected with a visible
  notice (Part H).
- **Allowed human senders only** (Part U); unknown bots ignored; DSH-Movie allowed
  only if explicitly configured.
- **Durable** sync token + event/outbound mapping (Part I) — survives restart.
- **Single** relay instance (pid-lock).
- **No** media, edits, deletions, threads, auto-discovery, multi-team, or
  multi-portal-per-platform routing.
- **No claim of IM delivery confirmation** (Part L).
- **No claim of native remote-user identity** (Part K).

The relay may accurately say:

> Messages from each platform are mirrored into one Matrix hub. A reply in the
> hub can be routed back to the originating platform. The original author is
> shown as text attribution, not as a native IM user. Delivery to the IM platform
> is not confirmed beyond acceptance by the bridge.

This avoids claiming general cross-platform collaboration before the routing and
identity problems are solved.

---

## Part P. Spike gate (must pass before implementation)

A small, time-boxed technical spike that **gates** the build. Each check maps to
an assumption that, if false, changes the design or the estimate:

1. Create a portal room through a bridge.
2. Add the relay bot MXID to `OPERATOR_MXIDS`; confirm it **is auto-invited**.
3. Send a message from the relay bot into the portal; confirm the bridge
   **forwards it to the IM platform**.
4. Observe **how the bridge echoes** that message back (sender, event type,
   `event_id`) and **what sender name appears on the IM side** (confirms the
   Part K double-prefix behaviour).
5. Confirm whether the **bridge's own dedup suppresses the echo**, and whether
   the relay can **distinguish its own outbound message from a bridge echo**
   (correlation-id feasibility — Part G / Part I).
6. Verify **`/sync` receives all relevant events** (inbound IM message, edits,
   redactions, membership, portal-state).
7. Verify whether **failed IM delivery produces any visible event** (Part L).
8. Test whether an **MXC from the portal is downloadable/visible in the hub**
   (Part F) — including whether Synapse enforces media access by room membership,
   any bridge upload visibility policy, and the federation/remote-HS case.
9. Test **group mention-only admission**: does a relay-bot message into a
   mention-gated group portal actually get delivered per the group policy?
   (Part V.)
10. Test **`/sync` recovery against real gaps** — not unit-test-only assumptions
    (Part J). Simulate: relay **restart during an outbound send**; **bridge
    restart while its outbox still holds messages**; **`/sync` token expiry**; a
    **gap longer than available history**; **duplicate events after restart**; and
    **portal membership loss + re-invitation**.
11. **Personal-WeChat-specific checks** (Part X): login expiry, rate limiting,
    delivery delay, missing remote message ids, unreliable echo detection, group
    mention-format differences, and account-restriction/ban risk.

**Run every check on all three platforms — WeCom, DingTalk, and especially
personal WeChat** (Part X), since identifier availability and echo reliability
differ. **If any behaviour differs from the assumptions above, the architecture
and/or workload must be revised before proceeding.** "No bridge changes" is an
*expectation to be proven here*, not a settled fact. The **four hard gates** that
stop the build if they fail are: **echo correlation** (#5), **sender prefixing**
(#4), **mention gating** (#9), and **delivery visibility** (#7).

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
11. **Sender allow-list defaults** (Part U) — is DSH-Movie allowed by default?
    (Recommend: no — explicit config only.) Are other bots / system messages
    allowed? Can room admins override? Per-portal policies?
12. **Edits & deletions** (Part S) — confirm the MVP rule: do not relay edits,
    redactions, or recalls; log them; never claim the IM side was updated.
13. **Hub lifecycle & migration** (Part T) — existing/manually-created hub,
    duplicate-hub prevention, DB-loss recovery, bot-token rotation.
14. **Group mention behaviour** (Part V) — how mention-only admission interacts
    with relay-bot posts.

---

## Part R. Recommendation

Build **Option A — a standalone single-instance Client-Server "Hub Relay" bot**,
in a new package, that:

- joins portals via the existing `OPERATOR_MXIDS` auto-invite (**config-only,
  zero bridge code changes expected** — gated on the Part P spike);
- runs a **net-new** `/sync` loop with durable `next_batch` recovery;
- forwards **text only**, one hub, one group per platform, **manual mapping**;
- attributes as `Platform / Name`, with the Part K double-prefix resolved;
- routes hub replies by **explicit `m.in_reply_to` only** (default target
  disabled by default; unroutable messages rejected with a visible notice);
- dedups on Matrix `event_id` **plus** a durable outbound correlation id;
- reuses `decideRelay`, `sender-prefix`, the `outbox` retry/backoff design, the
  `pid-file` lock, and the `metrics`/`health` patterns.

Defer media, quotes, auto-discovery, multi-team, encrypted hubs, and delivery
receipts to M3–M6 / post-MVP.

**Effort:** **3–4 developer-weeks** for the strict MVP (including the spike and
hardening); ~**6 developer-weeks** for the full bidirectional, media-and-reply,
auto-discovering, observable Hub Relay. The bridges are **expected** to require
**no protocol changes** — only an env-config addition — because the echo-filter
already relays any non-own sender and the consumer contract is already
consumer-agnostic; **this expectation is gated on the Part P spike.** The genuinely
new capability that does **not** exist anywhere in the repo today is the
**client-side `/sync` receive loop**; everything else is reuse or mirroring of
existing, tested patterns. The honest limitations to publish are **sender
identity** (Part K) and **IM-delivery observability** (Part L).

The relay's public one-liner must be no stronger than:

> Messages from each platform are mirrored into one Matrix hub. A reply in the
> hub can be routed back to the originating platform. The original author is
> shown as text attribution, not as a native IM user. Delivery to the IM platform
> is not confirmed beyond acceptance by the bridge.

---

## Part S. Event normalization & message lifecycle (Rev-2)

The relay's behaviour for each event kind must be **explicit, not implicit**.

| Event / msgtype | MVP behaviour |
|---|---|
| `m.text` | **Relay** (subject to `decideRelay` admission) |
| `m.notice` | **Ignore** (bridge system/feedback messages; never relayed either direction) |
| `m.image` / `m.video` / `m.audio` / `m.file` | **Ignore + log** in the MVP (media disabled, Part F). Post-MVP: reuse MXC or re-upload |
| Reply (`m.in_reply_to`) | Inbound: rewrite the reference to the hub `event_id`, or flatten to an attribution line if unmapped. Outbound: the routing key (Part H) |
| Edit (`m.replace` / `m.new_content`) | **Do not relay**; log; never claim the IM side was updated |
| Reaction (`m.annotation`) | **Do not relay**; log |
| Redaction (`m.room.redaction`) | **Do not relay a deletion to IM**; log; the hub copy may be redacted locally but the IM message stands |
| Remote recall / retract | Platform-specific and often invisible to Matrix; log if seen, do not propagate |
| Membership / portal-state | Update `hub_portals` / portal status; never treated as relayable content |

**MVP rule:** support `m.text` only; **explicitly ignore and log everything
else**. Edits, deletions, and recalls are **not** propagated in either direction,
and the relay must not imply the IM side changed.

---

## Part T. Hub lifecycle, migration & token rotation (Rev-2)

- **Hub already exists / manually created.** On start, resolve the hub from
  `hub_room_ids`. The state-event **type alone is not sufficient** to adopt a
  room — verify **all** of the following before adopting, otherwise refuse to
  start (do not silently create a second hub):
  - the hub **room id matches configuration**;
  - the relay **bot is a member**;
  - the configured **portals are valid**;
  - each portal's `im.matrix_china.portal` state **matches the configured
    platform and remote conversation**;
  - the room is **not encrypted** if MXC media reuse is ever expected (Part F);
  - the room contains **no conflicting portal mappings**;
  - the bot has permission to **send messages and read history**.
- **Fail-closed startup (Rev-4).** Adoption is **all-or-nothing — never partial**.
  On any mismatch the relay **refuses to start**, logs the specific reason, and
  alerts; it does not create a second hub or route into a questionable room:

  | Condition at startup | Behaviour |
  |---|---|
  | Hub state event missing | refuse to start (do not adopt) |
  | Portal configured but not joined | refuse to start; re-invite is not silent adoption |
  | Portal hint disagrees with config | refuse to start; config is authoritative, the hint is not (PORTAL-STATE-1) |
  | Portal belongs to a different platform / remote conversation | refuse to start |
  | Hub is encrypted while MXC reuse is expected | refuse to start, or start with media explicitly disabled |
  | Hub already contains conflicting portal mappings | refuse to start |
  | Configured portal room id invalid | refuse to start |

- **Idempotent creation.** Create the hub **only** if the `hub_state` row is
  absent; the row makes creation restart-safe.
- **Duplicate prevention.** One `hub_room_id` per team in config + `hub_state`
  uniqueness + the `pid-file` single-instance lock.
- **DB-loss recovery.** If the relay's DB is lost, rebuild `hub_map` lazily from
  `/sync` + `im.matrix_china.portal` hints. Until rebuilt, mapping-dependent
  routing is **degraded**: reject replies that cannot be resolved rather than
  guessing. Recovery must **not** create duplicate forwarding:
  - **do not backfill old portal messages into the hub**;
  - resume only from a **safe sync point or current live events**;
  - mark mapping-dependent routing **degraded** until rebuilt;
  - require **explicit operator action** before enabling any historical replay.
  The relay already must not replay old messages as commands (Part J); it must
  equally **not re-forward old portal messages into the hub**.
- **Bot-token rotation.** Load the token from env/secret and support reload
  without losing state. On `M_UNKNOWN_TOKEN` / 401, **fail closed** — stop
  sending and alert — do not crash-loop.

---

## Part U. Sender allow-list policy (Rev-2)

- **Outbound (hub → portal) defaults:** relay **only** explicitly allowed
  **human** MXIDs (`allowed_hub_senders`). **No unknown bots.** **DSH-Movie is
  allowed only if explicitly configured** (`allow_bots: false` by default). All
  other senders are **ignored + logged**, never routed.
- **System messages** (`m.notice`) are never relayed outbound.
- **Inbound (portal → hub):** platform ghost senders are the mirrored users and
  are admitted per `decideRelay`; the relay's **own** hub posts are ignored
  (Part G).
- **Enforce the allow-list on every event path (Rev-3).** Sender validation is
  **not** limited to normal text: it must also gate **replies, edits, reactions,
  redactions, thread events, bot-generated messages, system messages, and
  membership changes** that could trigger processing. The MVP ignores most
  non-text events, but the router must **validate the sender before any future
  event type is enabled**, so a disallowed sender can never act through a
  side-channel event.
- **Room-admin override:** not in the MVP — policy is config-driven only (open
  decision, Part Q #11).
- **Per-portal sender policies:** out of MVP, but the config schema should allow
  a per-portal allow-list later.

---

## Part V. Group mention admission (Rev-2)

The bridges may apply **mention-only** group admission
(`packages/core/src/group-admission.ts`; WeChat `WECHAT_REQUIRE_MENTION`). A
relay-bot post into a mention-gated group portal may or may not be delivered,
depending on: whether the bot is treated as an operator; whether mention-gating
applies to operator messages; whether the body contains a valid `@mention`; and
the platform's required mention format.

**MVP guidance:** prefer group portals configured in admission mode `all`, or
ensure the relay includes a platform-valid mention. **Do not assume delivery** —
verify in the spike (Part P #9). Otherwise the relay may post into the portal yet
the IM platform may not deliver to group participants per the expected policy.

---

## Part W. Observability & alerting detail (Rev-2)

Distinct stage signals (Part J) with recommended alerts:

| Signal | Alert when |
|---|---|
| `portal_event_received` / `hub_event_sent` | baseline traffic; sudden drop to zero |
| `hub_reply_received` / `portal_send_accepted` | outbound path healthy |
| `portal_send_failed` | sustained failures (bridge or IM down) |
| `echo_suppressed` | loop-prevention working; a spike may signal mis-correlation |
| `routing_rejected` | spike → routing/UX problem or missing mapping |
| `sync_gap` | gap > threshold → possible lost events; portal `degraded` |
| `portal_membership_lost` | relay kicked/left a portal |
| `dead_lettered` | any occurrence (terminal failure) |
| `hub_sync_lag_seconds` | high lag → relay falling behind |
| `hub_portals_degraded` | > 0 → investigate bridge/IM health |
| token invalid (401) | immediate — fail closed (Part T) |

**Bridge-offline vs IM-disconnected:** do not rely on a naive portal-silence
timeout, and do **not** infer platform health solely from message silence — a
bridge process can be up while its WeChat/WeCom/DingTalk connection is down. Use,
in preference order: the bridge **`/health`** endpoint; **connection state** if
exposed; **portal state events**; **control-room status**; and **explicit operator
feedback**. If none of these signals is available, the relay must report **"no
recent traffic"**, **not** "bridge offline" — silence alone cannot distinguish a
quiet platform from a dead connection.

---

## Part X. Personal WeChat — experimental caveats (Rev-3)

Personal WeChat runs over an **unofficial protocol** and is materially less
reliable than WeCom or DingTalk. The spike and all manual tests must account for:

- **login expiration** (the session drops without operator action);
- **rate limiting** on sends;
- **message delivery delay**;
- **missing remote message ids** (weakens correlation, Part G);
- **unreliable echo detection** (weakens loop prevention, Part G);
- **group mention-format differences** (affects admission, Part V);
- **account restriction or ban risk** from automation.

The Hub Relay must **not** present personal WeChat as reliable as WeCom or
DingTalk. Its public status stays **experimental**, and the relay should surface
WeChat-specific degradation (Part W) rather than mask it.

---

## Part Y. Build decision & sequencing (Rev-3)

**Should `matrix-china-im` wait for the Hub Relay? No.** The bridges already have
independent value — separate portal rooms, Matrix client access, operator replies,
customer-support / team-inbox workflows, archival and automation, and DSH-Movie as
an optional consumer. None of these require the Hub Relay. **Publish the bridges
as-is**; that is the safer path.

**Should the Hub Relay be built? Yes — but only as an experimental, optional
component, and only after the Part P spike passes.** It enables a genuinely useful
collaboration pattern:

```
WeChat group ─┐
WeCom group ──┼── shared Matrix hub ── human operators / bots
DingTalk group┘
```

**The first version must NOT promise:** native remote-user identity; guaranteed IM
delivery; **reliable personal WeChat support**; media, edits, reactions, or
deletion propagation; merged private chats; multiple conversations per platform;
automatic portal discovery; thread-based routing; **multi-host deployment**;
**encrypted-hub media reuse**; or **production-grade cross-platform
collaboration**. Each is explicitly deferred (Parts F, K, L, O, S, X) and may be
claimed only once the corresponding spike check and lifecycle work are complete.

---

## Part Z. Readiness verdict & gated sequencing (Rev-4)

**Verdict: ready to start the spike and M0 scaffolding — NOT ready for full MVP
implementation.** Rev-3/Rev-4 fixed the main architectural weaknesses and the
document is detailed enough for a small, time-boxed validation phase. But the
"no bridge change" assumption is still conditional and several
implementation-critical behaviours have **not** been observed in the real bridges,
so the design is **not frozen**.

**Decision:**

- **Publish `matrix-china-im` as-is.**
- **Start the Hub Relay spike now.**
- **Do not commit to the full M1–M6 build until the spike passes.**
- If the spike fails on **echo correlation, sender prefixing, mention gating, or
  delivery visibility**, revise the design or add bridge-side support before
  continuing.

**Remaining blockers (gates before full implementation):**

1. **Echo correlation unverified** — the ladder (Part G) is a plan, not proof that
   the bridges expose enough identifiers. *Gate:* run on all three platforms,
   especially personal WeChat; if remote message ids are missing or echoes are
   unreliable, a bridge-side correlation event or a different architecture may be
   needed.
2. **Double prefixing may require bridge changes** (Part K) — inspect the actual
   IM-side text and use **one attribution layer only**. A clean author label
   *without* the bot prefix needs sender-/message-specific prefix control in the
   bridge — no longer a pure config change.
3. **Group mention gating may block relay messages** (Part V) — verify whether
   operator messages bypass gating, whether the relay bot is treated as an
   operator, whether the body carries a valid platform mention, and whether
   filtering runs before or after prefixing. Otherwise use `all`-admission groups
   or emit the required mention.
4. **IM delivery remains unobservable** (Part L) — the relay can prove Synapse
   accepted, not that the platform delivered. Keep the limitation visible in the
   hub and logs; delivery receipts need a bridge-side state/outbox signal.
5. **`/sync` recovery must be tested with real gaps** — see the Part P #10
   simulations; these must not stay unit-test-only.
6. **Hub adoption needs concrete acceptance criteria** — see the Part T fail-closed
   table; prefer a clear fail-closed startup over partial adoption.

**Sequencing:**

1. Publish `matrix-china-im` as-is.
2. Run the time-boxed Part P spike against real WeChat, WeCom, and DingTalk groups.
3. Implement the independent `/sync`, state, routing, and observability skeleton
   (the M0 / spike-independent work in Part N) in parallel.
4. **Freeze M2 only after** echo correlation, attribution, mention gating, and
   restart recovery pass.
5. If any critical assumption fails, **revise the bridge or reduce MVP scope**
   rather than ship a fragile relay.

The design is now good enough to execute; the real-world spike remains the
decision point.
