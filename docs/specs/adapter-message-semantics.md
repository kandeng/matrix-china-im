# Adapter Message Semantics Spec (AMSS)

> **Status: NORMATIVE.** Version 1.0.0 (authored at M1).
> This document is the **cross-language source of truth** for message semantics in
> `matrix-china-im`. `design01.md` Part F fixes the *shapes*; the AMSS fixes the *semantics* so the
> Rust WeChat bridge cannot drift from the TypeScript core. Both the TS interfaces
> (`packages/core`) and the Rust structs (`crates/wechat-bridge`) are **projections of this spec**.
>
> The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHOULD**, **SHOULD NOT**, **MAY**
> are to be interpreted as described in RFC 2119.

## 0. Scope, reading guide, and enforcement

- **Applies to:** all three bridges (WeChat/Rust, WeCom/TS, DingTalk/TS) and to any consumer of the
  portal rooms (notably DSH-Movie, via `docs/specs/dsh-movie-contract.md`).
- **Enforcement:** every rule below carries a stable **rule ID**. The golden conformance fixtures
  (`packages/core/test/fixtures/**`, `design01.md` M.1) are each tagged with the rule ID(s) they
  verify and are asserted by **both** `vitest` (TS) and `cargo test` (Rust). CI **MUST** fail when
  the two implementations disagree on any fixture. A rule with no fixture is a spec defect.
- **Change policy:** adding a rule ID is a minor change; renumbering, removing, or changing the
  observable behaviour of an existing rule ID is a **breaking** change and MUST bump the AMSS
  major version and update `docs/specs/dsh-movie-contract.md` in the same commit.
- **Defaults:** every configuration knob referenced here (`mediaCaptionWindowMs`,
  `textMediaWindowMs`, `media_max_size_bytes`, pacing caps, dedup TTL, …) has its default pinned in
  `design01.md` Part N / the per-bridge env template; the AMSS pins the *behaviour*, not the number,
  except where a number is itself the interoperability contract (explicitly stated inline).

---

## 1. `TS-*` — timestamps and ordering

- **TS-1 (unit).** All `timestamp` / `origin_server_ts` values produced or consumed by a bridge
  MUST be **milliseconds since the Unix epoch, UTC**.
- **TS-2 (source).** An inbound event's timestamp MUST be the remote platform's creation time when
  present and valid; otherwise the bridge MUST substitute the local receive time. "Valid" means
  satisfying TS-3.
- **TS-3 (future-skew rejection).** An inbound event whose timestamp is more than **+60 s** ahead of
  the bridge's local clock MUST be rejected (dropped, logged, and surfaced via a control-room
  `m.notice` per NOTICE-1). It MUST NOT be delivered to the portal.
- **TS-4 (catch-up window).** On (re)connect, a bridge MUST admit historical events whose timestamp
  is within the **15-minute** catch-up window (`admitOrigin`), and MUST drop older ones except when
  delivered as an explicit backfill (BACKFILL-*).
- **TS-5 (per-conversation ordering).** Within one remote conversation, events MUST be delivered to
  the portal in non-decreasing timestamp order; ties MUST be broken by `remoteMessageId`
  lexicographic order. Cross-conversation ordering is NOT guaranteed.
- **TS-6 (backfill timestamps).** Backfill events MUST carry their **historical** timestamp as
  `origin_server_ts` (not the delivery time), so they sort correctly in the timeline.

## 2. `QUOTE-*` — replies and quote mapping

- **QUOTE-1 (inbound relation).** An inbound message with `replyToRemoteMessageId` that resolves in
  `event_mapping` MUST be emitted with `m.relates_to` = `{ "m.in_reply_to": { "event_id": <mapped> } }`.
- **QUOTE-2 (unmapped reference fallback).** If `replyToRemoteMessageId` does NOT resolve in
  `event_mapping` (e.g. the referenced message was dropped under `mention-only` and never
  emitted), the bridge MUST NOT emit a broken `m.relates_to` and MUST NOT retroactively create
  a ghost to attribute it; instead it MUST prepend an inline quoted-text attribution to the
  body (a `> [Name]: ...` line, or a "replying to an unmirrored message" note when the
  name/text is unavailable). The miss MUST be logged at debug level.
- **QUOTE-3 (outbound reverse-map).** An outbound reply MUST resolve its target by looking up
  `event_mapping` on the Matrix `event_id` (direction = inbound) to obtain the remote message id; if
  unmapped, the reply MUST be sent as a plain (unrelated) message per QUOTE-2 semantics.
- **QUOTE-4 (quote-to-self = implicit mention).** In a mention-gated group, a remote message that
  quotes a message authored by the bridge's own ghost MUST be treated as an implicit @-mention of
  the bot (i.e. it satisfies the admission gate of §7).

## 3. `MEDIA-*` — media pipeline (cross-language, `design01.md` F.1)

- **MEDIA-1 (prompt fetch + size gate).** Inbound remote media MUST be fetched promptly (remote
  URLs/keys expire) and MUST be rejected cleanly when `size > media_max_size_bytes`. "Cleanly" =
  F.3: a text part plus an `m.notice` placeholder carrying the `media_error` code; the conversation
  MUST NOT be left in a partial state.
- **MEDIA-2 (mime sniff).** The effective mimetype MUST be determined by **magic-byte sniffing**,
  not by the remote-supplied extension/claim. A disallowed mimetype MUST be rejected cleanly
  (MEDIA-1).
- **MEDIA-3 (transcode to Matrix-friendly).** Inbound media MUST be transcoded where required
  (SILK→Opus/OGG as `m.audio`; video thumbnail generation; image normalization) before upload.
- **MEDIA-4 (emit shape).** Uploaded media MUST be emitted as `m.image` / `m.video` / `m.audio` /
  `m.file` with `url` = the `mxc://` URI, `body` = filename, and `info` = `{ mimetype, size, w?, h?,
  duration?, thumbnail_url? }`.
- **MEDIA-5 (multi-attachment ordering).** Multiple attachments on one remote message MUST be
  delivered in remote order, preserving per-conversation FIFO (TS-5).
- **MEDIA-6 (caption coalescing).** A text caption arriving within `mediaCaptionWindowMs`
  (default **5000 ms**) of a media item MUST be coalesced into that media event's `body`; a media
  item arriving within `textMediaWindowMs` (default **1500 ms**) after a text message MUST be
  coalesced into that text event. Outside the windows they are separate events.
- **MEDIA-7 (thumbnail failure = skip-only).** A thumbnail-generation failure MUST NOT reject the
  attachment; the event MUST be emitted without `thumbnail_url`.
- **MEDIA-8 (no MXC deletion).** A bridge MUST NEVER delete an uploaded MXC object (retention is a
  declared non-goal; deletion would orphan history).
- **MEDIA-9 (outbound).** Outbound `mxc://` MUST be downloaded, validated, and transcoded to the
  remote platform's limits; oversize/unsupported MUST be rejected cleanly with **no partial send**
  and surfaced via `getStatus()`.

## 4. `TEXT-*` — text, mentions, display names

- **TEXT-1 (mentions object).** Inbound events MUST populate `m.mentions` from
  `mentions.{state,self,userIds}`; `self` denotes an @-mention of the bot/bridge.
- **TEXT-2 (remote @-markup).** Remote @-markup MUST be **stripped** from the plain `text` body and
  represented solely via `m.mentions` (avoids double-rendering and spoofable markup).
- **TEXT-3 (display-name resolution).** The display name used for a sender MUST follow the
  resolution order of `design01.md` G.4 (remote `senderName` sanitized → ghost `display_name` →
  remote id fallback).
- **TEXT-4 (outbound prefix).** When prefixing applies (G.4: group rooms, or DMs configured to
  prefix), the outbound body MUST be exactly `"[<displayName>]: <body>"`. The delimiter `"]: "` is
  reserved and protected by SANITIZE-6.

## 5. `ID-*` — identity and room derivation

- **ID-1 (ghost MXID).** A ghost MXID MUST be deterministic from `(platform, remote_user_id)` so
  re-provisioning is idempotent, and MUST live in the bridge's reserved, admin-non-rewritable
  namespace (`@<platform-prefix>_<localpart>:<homeserver>`).
- **ID-2 (portal room).** A portal room id/alias MUST be deterministic from
  `(platform, remote_conversation_id)`; creation MUST be a single atomic transaction and idempotent
  under race (`portal_rooms` UNIQUE `(platform, remote_conversation_id)`).
- **ID-3 (isGroup derivation).** Group-ness MUST be derived per platform: DingTalk
  `conversationType` `"1"` = DM / `"2"` = group; personal WeChat `@chatroom` suffix on the
  conversation id = group; WeCom per its chat-type field. A bridge MUST NOT trust a remote
  "isGroup" boolean that contradicts these.
- **ID-4 (bijection).** The `remote_sender_id ↔ ghost MXID` and
  `remote_conversation_id ↔ portal room` bijections MUST be persisted (`ghost_users`,
  `portal_rooms`) and MUST be the only source of truth for routing.

## 6. `DEDUP-*` — two-layer deduplication and idempotency

- **DEDUP-1 (inbound dedup).** An inbound event whose key `(platform, remote_message_id,
  direction=in)` is present in `dedup` (within TTL) MUST be dropped silently (counted in metrics).
- **DEDUP-2 (adapter-echo layer).** A message echoed back by the adapter that corresponds to our
  own outbound send MUST be suppressed using the outbound send's remote id (layer 1).
- **DEDUP-3 (bridge-replay layer).** Appservice transaction replays (same `txnId`) MUST be
  idempotent: the second delivery MUST produce no additional remote send (layer 2).
- **DEDUP-4 (send idempotency key).** Every outbound send MUST carry the idempotency key
  `sha256(scope + peerId + logicalId)`; a duplicate key MUST NOT produce a second remote send.
- **DEDUP-5 (TTL prune).** A periodic job MUST prune `dedup` rows older than the TTL and prune
  completed/failed `outbox` rows. `event_mapping` MUST be retained (quote reverse-map). Ghost users
  are NEVER pruned (GC non-goal).

## 7. Group admission gate (`group-admission` vectors)

- **GA-1 (mode `all`).** When a group's mode is `all`, every group message MUST be admitted.
- **GA-2 (mode `mention-only`).** When mode is `mention-only`, a group message MUST be admitted
  **iff** `mentions.self` is true **or** QUOTE-4 (quote-to-self) holds; otherwise dropped.
- **GA-3 (DM).** DMs are always admitted regardless of mode.
- **GA-4 (capability gate).** If `capabilities.group` is false, group messages MUST be dropped
  (CAP-1); this precedes GA-1/2.

## 8. `ERR-*` — error taxonomy and fail-closed behaviour

- **ERR-1 (classification).** Every send failure MUST map to a `SendResult.errorCode` plus a
  `retriable` boolean; the taxonomy is fixed in `design01.md` (rate-limit, network, auth, oversize,
  unsupported-type, platform-reject, unknown).
- **ERR-2 (retriable).** `retriable=true` MUST enqueue into the per-conversation FIFO outbox with
  exponential backoff + jitter, bounded by max attempts; on exhaustion it becomes a clean reject
  (F.3 `m.notice`).
- **ERR-3 (fail-closed).** `retriable=false` MUST NOT be retried and MUST surface as a clean reject
  (F.3). An **unknown/unclassified** error MUST be treated as `retriable=true` but bounded by
  ERR-2 (never silently dropped, never unbounded).

## 9. `CAP-*` — capability gating

- **CAP-1.** `capabilities.{group,media,replies,cards}` MUST gate behaviour: `media=false` → media
  rejected cleanly; `replies=false` → relations dropped (message still delivered); `cards=false` →
  CARD-* normalization disabled; `group=false` → GA-4.
- **CAP-2.** `capabilities.maxMediaBytes` MUST be enforced on both directions (MEDIA-1/MEDIA-9).
- **CAP-3.** The Matrix core MUST NOT branch on `platform` beyond reading `capabilities`; all
  platform differences MUST flow through the adapter + capabilities.

## 10. `CARD-*` — DingTalk card / richText normalization (`design01.md` G.5)

- **CARD-1.** With `dingtalk_render_cards` enabled, a richText/card MUST normalize to an `m.text`
  (+ `format: org.matrix.custom.html` body, HTML-escaped per SANITIZE-5) plus zero-or-more `m.image`
  parts for embedded images, in source order.
- **CARD-2.** An optional custom event MAY additionally be emitted carrying the structured card;
  consumers MUST ignore unknown custom events.
- **CARD-3.** With `dingtalk_render_cards` disabled, the card MUST degrade to a plain-text
  rendering (title + textual parts), never to a drop.

## 11. `BACKFILL-*` — historical delivery

- **BACKFILL-1 (marker).** Backfill events MUST carry the content marker
  `"im.matrix_china.backfill": true`.
- **BACKFILL-2 (never a turn).** A backfill event is **delivered-but-never-a-turn**: consumers
  (DSH-Movie) MUST NOT generate a reply for it.
- **BACKFILL-3 (timestamps).** Backfill MUST use historical `origin_server_ts` (TS-6).
- **BACKFILL-4 (stripped-marker fallback).** If the marker is absent/stripped, consumers MUST apply
  the freshness gate: ignore events predating the bot's join into the room.

## 12. `NOTICE-*` — system messages and loop prevention

- **NOTICE-1.** Every bridge-generated system/placeholder message (media-error placeholder,
  back-pressure/rate-limit notice, control-room feedback) MUST use msgtype **`m.notice`**.
- **NOTICE-2.** Consumers MUST ignore all `m.notice` (never an actionable turn).
- **NOTICE-3.** Together NOTICE-1/2 prevent bot↔bot and bridge↔bridge feedback loops; a bridge MUST
  NOT emit actionable `m.text` for system conditions.

## 13. `PORTAL-STATE-*` — the portal state event as a best-effort hint

- **PORTAL-STATE-1.** The `im.matrix_china.portal` state event (`state_key` `""`, one per room) is a
  **best-effort hint**, NOT routing truth; routing truth is ID-4.
- **PORTAL-STATE-2.** Under `neutral_room_names` the event's `platform` MUST be `null`.
- **PORTAL-STATE-3.** Consumers MUST define default behaviour for when the event is absent or
  `null` (neutrality mode).
- **PORTAL-STATE-4.** Tampering/superseding by a non-bridge sender MUST trigger a bounded
  self-heal re-assert by the bridge; the creator-MXID namespace is the tamper-resistant fallback.

## 14. `SANITIZE-*` — remote-supplied string normalization (ingress)

Applies to `conversationName`, `senderName`, room name/topic, and ghost `display_name`.

- **SANITIZE-1.** MUST strip C0/C1 control characters and bidi-override characters
  (U+202A–U+202E, U+2066–U+2069).
- **SANITIZE-2.** MUST collapse internal newlines/runs of whitespace to single spaces (room
  name/topic/display_name); bodies keep a single newline only where the platform semantics require
  it and the consumer escapes per SANITIZE-5.
- **SANITIZE-3.** MUST NFKC-normalize.
- **SANITIZE-4.** MUST length-cap and append an ellipsis when truncated.
- **SANITIZE-5.** MUST HTML-escape whenever the value is placed into a `format:`-HTML body.
- **SANITIZE-6 (prefix-spoofing guard).** A sanitized `senderName` MUST NOT be able to reproduce the
  `"]: "`/bracket prefix delimiter of TEXT-4; any occurrence MUST be neutralized so a sender cannot
  forge another sender's prefix.
- **SANITIZE-7 (empty fallback).** An empty/whitespace-only result MUST fall back to a safe default
  (remote id or platform label), never to an empty display name.

---

## 15. Conformance fixtures and rule tagging

- Fixtures live once under `packages/core/test/fixtures/{sender-prefix,media,pacing,
  group-admission,card,media-failure,sanitize}/*.json` (inputs + expected outputs).
- Each fixture JSON MUST carry a `"rules": ["TS-3", ...]` field listing the rule IDs it verifies.
- The TS conformance runner (`packages/core/test/conformance.test.ts`) and the Rust
  `cargo test` suite MUST both load the same fixtures; divergence fails CI.
- Media fixtures use small, generated, deterministic assets committed as normal git blobs; the
  oversized-reject case generates its large input at test time (never a committed blob).
- Vectors that verify behaviour specified only in `design01.md` (e.g. pacing, Part N / D.3.1)
  tag the DESIGN part (e.g. `"rules": ["Part-N/pacing"]`) instead of an AMSS rule ID.
