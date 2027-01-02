//! The assembled WeChat inbound pipeline (design.md G.1, Part D/E/F).
//!
//! [`WechatAdapter`] wires every projection built in Batches A–D into the single
//! inbound path the TS adapters express in `processInbound`:
//!
//! ```text
//! poll backend -> normalize (D.2.1) -> catch-up window (TS-3/4)
//!   -> dedup (DEDUP-1/2) -> bridge policy -> group admission (GA-*)
//!   -> ensure portal (E.2) + ghost (ID-1) -> media attach (F.1) with
//!      F.3 failure notices -> emit as the ghost -> event-mapping (QUOTE-1)
//! ```
//!
//! The gate ordering is pure ([`gate_inbound`]) and unit-tested without a
//! backend/store/clock; the emit path is a thin async wrapper over the injectable
//! [`MatrixClient`] + [`MappingStore`], exercised end-to-end with the synthetic
//! [`FakeWechatBackend`](super::fake_backend::FakeWechatBackend) +
//! [`FakeMatrixClient`](crate::matrix::client::FakeMatrixClient) — no live WeChat,
//! no network. QR-login and logout/kick events are folded into the same loop.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};

use crate::core::group_admission::{admit_group_message, Admission, AdmissionInput};
use crate::core::media::{
    check_media_size, check_mime_allowed, default_media_config, msg_type_for_mime, MediaConfig,
    MediaFailureCode, MediaGate,
};
use crate::core::media_failure::{
    resolve_media_failure, AttachmentInjection, MediaDirection, MediaFailureInput, ResolvedEvent,
};
use crate::core::membership::{MembershipReconciler, ReinviteConfig, DEFAULT_REINVITE_CONFIG};
use crate::core::provisioning::{
    build_ghost_provisioning, build_portal_creation_request, commit_ghost, commit_portal,
    default_portal_config, CommitGhostParams, CommitPortalParams, GhostProfile, PortalConfig,
    PortalParams,
};
use crate::core::relates::{build_in_reply_to, quote_fallback_line};
use crate::core::sender_prefix::{format_outbound, PrefixConfig};
use crate::core::timestamps::{TimestampConfig, DEFAULT_TIMESTAMP_CONFIG};
use crate::core::types::{GroupMode, InboundMessage, Platform};
use crate::matrix::client::{MatrixClient, MatrixError};
use crate::persist::dedup::Deduper;
use crate::persist::store::{Direction, EventMappingRow, MappingStore, StoreError};

use super::backend::{BackendError, BackendEvent, BackendMessage, WechatBackend};
use super::catchup::{decide_catchup, CatchupDecision, EventOrigin};
use super::normalize::normalize_inbound;
use super::policy::{resolve_policy, PolicyConfig, PolicyDecision};
use super::qr::{QrAction, QrConfig, QrLoginStore, DEFAULT_QR_CONFIG};

/// Errors surfaced while running the adapter.
#[derive(Debug, thiserror::Error)]
pub enum AdapterError {
    #[error("backend error: {0}")]
    Backend(#[from] BackendError),
    #[error("matrix error: {0}")]
    Matrix(#[from] MatrixError),
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// Everything the pipeline needs that is not an injectable port.
#[derive(Debug, Clone)]
pub struct AdapterConfig {
    pub platform: Platform,
    pub homeserver: String,
    pub group_mode: GroupMode,
    pub policy: PolicyConfig,
    pub portal: PortalConfig,
    /// G.1 step-4a re-invite policy (Part N `reinvite_*`). The desired roster is
    /// `portal.auto_invite_users`; the service-account subset is re-invited uncapped.
    pub reinvite: ReinviteConfig,
    pub prefix: PrefixConfig,
    pub media: MediaConfig,
    pub timestamps: TimestampConfig,
    pub qr: QrConfig,
    pub state_dir: PathBuf,
}

impl Default for AdapterConfig {
    fn default() -> Self {
        Self {
            platform: Platform::WechatPersonal,
            homeserver: "localhost".to_string(),
            group_mode: GroupMode::All,
            policy: PolicyConfig::default(),
            portal: default_portal_config(),
            reinvite: DEFAULT_REINVITE_CONFIG.clone(),
            prefix: PrefixConfig {
                sender_prefix: true,
                platform_lacks_attribution: false,
                max_length: 100,
            },
            media: default_media_config(),
            timestamps: DEFAULT_TIMESTAMP_CONFIG,
            qr: DEFAULT_QR_CONFIG,
            state_dir: PathBuf::from("./state/wechat"),
        }
    }
}

/// Why an inbound message was dropped before emit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DropReason {
    /// Unacceptably far in the future (TS-3).
    FutureSkew,
    /// Older than the 15-minute catch-up window (TS-4 / D.1).
    Stale,
    /// The platform's echo of our own outbound send (DEDUP-2).
    OwnEcho,
    /// An inbound replay within the dedup TTL (DEDUP-1).
    InboundDuplicate,
    /// Rejected by the operator's DM/group allow-lists.
    Policy(PolicyDecision),
    /// Rejected by the AMSS group mention gate (GA-*).
    NotAdmitted(&'static str),
}

/// The verdict for one normalized inbound message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    /// Admit and emit, tagged with its catch-up origin.
    Admit { origin: EventOrigin },
    /// Drop before emit.
    Drop(DropReason),
}

/// Precomputed store/backend lookups the pure gate needs (keeps it hermetic).
#[derive(Debug, Clone, Copy, Default)]
pub struct GateFlags {
    /// DEDUP-2: the backend echoed one of our own sends.
    pub is_own_echo: bool,
    /// DEDUP-1: an inbound replay within TTL.
    pub is_inbound_duplicate: bool,
    /// The backend's `capabilities.group` (GA-4).
    pub caps_group: bool,
}

/// The PURE inbound gate: catch-up window -> own-echo -> inbound-dup -> policy ->
/// group admission. `raw` supplies the mention/quote hints (not carried on the
/// normalized message); `now_ms`/`cfg` make it clock- and config-driven but free
/// of any backend/store/network dependency.
pub fn gate_inbound(
    msg: &InboundMessage,
    raw: &BackendMessage,
    now_ms: i64,
    cfg: &AdapterConfig,
    flags: &GateFlags,
) -> Gate {
    // 1. Catch-up window (TS-3/TS-4).
    match decide_catchup(msg.timestamp, now_ms, cfg.timestamps, false) {
        CatchupDecision::DropFutureSkew => Gate::Drop(DropReason::FutureSkew),
        CatchupDecision::DropStale => Gate::Drop(DropReason::Stale),
        CatchupDecision::Admit { origin } => {
            // 2. Adapter echo (DEDUP-2) — swallow our own send's reflection.
            if flags.is_own_echo {
                return Gate::Drop(DropReason::OwnEcho);
            }
            // 3. Inbound replay (DEDUP-1).
            if flags.is_inbound_duplicate {
                return Gate::Drop(DropReason::InboundDuplicate);
            }
            // 4. Bridge-local operator policy.
            let policy = resolve_policy(msg, &cfg.policy);
            if !policy.admitted() {
                return Gate::Drop(DropReason::Policy(policy));
            }
            // 5. AMSS group admission gate (GA-*).
            let admission = admit_group_message(&AdmissionInput {
                is_group: msg.is_group,
                capabilities_group: flags.caps_group,
                mode: cfg.group_mode,
                mentions_self: raw.mentions_self,
                quote_to_self: raw.quote_to_self,
            });
            match admission {
                Admission::Admit => Gate::Admit { origin },
                Admission::Deny { reason } => Gate::Drop(DropReason::NotAdmitted(reason)),
            }
        }
    }
}

/// Outcome counters for one [`WechatAdapter::run_once`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct InboundReport {
    pub polled: usize,
    pub messages: usize,
    pub admitted: usize,
    pub dropped: usize,
    pub emitted_events: usize,
    pub media_failures: i64,
    pub portals_created: usize,
    pub ghosts_created: usize,
    /// G.1 step-4a: members (re-)invited while reconciling an existing portal.
    pub members_reinvited: usize,
    /// G.1 step-4a: capped-operator / banned-member alerts raised this pass.
    pub membership_alerts: usize,
    pub qr_surfaced: usize,
    pub qr_deleted: usize,
    pub status_changes: usize,
    pub logged_out: usize,
}

/// The events to emit for one admitted message, plus its F.3 metrics.
struct EmitPlan {
    events: Vec<Value>,
    media_failures: i64,
}

fn gate_code(gate: &MediaGate) -> Option<MediaFailureCode> {
    match gate {
        MediaGate::Ok { .. } => None,
        MediaGate::Err { error, .. } => Some(*error),
    }
}

/// The assembled WeChat bridge adapter.
pub struct WechatAdapter {
    cfg: AdapterConfig,
    backend: Arc<dyn WechatBackend>,
    matrix: Arc<dyn MatrixClient>,
    store: Box<dyn MappingStore + Send>,
    qr: QrLoginStore,
    /// G.1 step-4a membership reconciler (holds attempt/alert bookkeeping).
    reconciler: MembershipReconciler,
}

impl WechatAdapter {
    /// Assemble an adapter from its config + injectable ports + durable store.
    pub fn new(
        cfg: AdapterConfig,
        backend: Arc<dyn WechatBackend>,
        matrix: Arc<dyn MatrixClient>,
        store: Box<dyn MappingStore + Send>,
    ) -> Self {
        let qr = QrLoginStore::new(cfg.state_dir.join("qr-login.png"));
        let reconciler = MembershipReconciler::new(cfg.reinvite.clone());
        Self {
            cfg,
            backend,
            matrix,
            store,
            qr,
            reconciler,
        }
    }

    pub fn config(&self) -> &AdapterConfig {
        &self.cfg
    }

    pub fn qr_store(&self) -> &QrLoginStore {
        &self.qr
    }

    /// Drain one batch of backend events and drive the full inbound pipeline.
    pub async fn run_once(&self, now_ms: i64) -> Result<InboundReport, AdapterError> {
        let events = self.backend.poll_events().await?;
        let mut report = InboundReport {
            polled: events.len(),
            ..Default::default()
        };
        for ev in events {
            match ev {
                BackendEvent::Message(raw) => {
                    report.messages += 1;
                    self.handle_message(&raw, now_ms, &mut report).await?;
                }
                BackendEvent::Qr(qr) => match self.qr.handle_event(&qr, now_ms, &self.cfg.qr)? {
                    QrAction::Surface(_) => report.qr_surfaced += 1,
                    QrAction::Deleted => report.qr_deleted += 1,
                    QrAction::None => {}
                },
                BackendEvent::Status(s) => {
                    report.status_changes += 1;
                    if s.logged_out {
                        report.logged_out += 1;
                    }
                }
            }
        }
        Ok(report)
    }

    async fn handle_message(
        &self,
        raw: &BackendMessage,
        now_ms: i64,
        report: &mut InboundReport,
    ) -> Result<(), AdapterError> {
        let msg = normalize_inbound(raw, self.cfg.platform, now_ms);
        let deduper = Deduper::new(self.store.as_ref());
        let flags = GateFlags {
            is_own_echo: deduper.is_own_echo(self.cfg.platform, &msg.remote_message_id, now_ms)?,
            is_inbound_duplicate: deduper.is_inbound_duplicate(
                self.cfg.platform,
                &msg.remote_message_id,
                now_ms,
            )?,
            caps_group: self.backend.capabilities().group,
        };

        match gate_inbound(&msg, raw, now_ms, &self.cfg, &flags) {
            Gate::Drop(_) => {
                report.dropped += 1;
                return Ok(());
            }
            Gate::Admit { .. } => {}
        }

        // New, admitted inbound: mark it seen so a replay is deduped (DEDUP-1).
        deduper.mark_inbound(self.cfg.platform, &msg.remote_message_id, now_ms)?;

        let (room_id, created) = self.ensure_portal(&msg, now_ms, report).await?;
        // G.1 step 4a: reconcile membership only for an EXISTING portal (a fresh
        // room already carries the E.2 invite list; re-inviting would be a no-op).
        if !created {
            self.reconcile_membership(&room_id, now_ms, report).await?;
        }
        let ghost_mxid = self.ensure_ghost(&msg, now_ms, report).await?;
        let plan = self.build_emit_plan(&msg, &ghost_mxid).await?;
        report.media_failures += plan.media_failures;

        let mut first_event_id: Option<String> = None;
        for content in &plan.events {
            let eid = self
                .matrix
                .send_event(&room_id, &ghost_mxid, "m.room.message", content)
                .await?;
            if first_event_id.is_none() {
                first_event_id = Some(eid);
            }
            report.emitted_events += 1;
        }

        // QUOTE-1: map remote_message_id -> the first mirrored matrix event id.
        if let Some(eid) = first_event_id {
            self.store.put_event_mapping(&EventMappingRow {
                platform: self.cfg.platform,
                remote_message_id: msg.remote_message_id.clone(),
                matrix_event_id: eid,
                direction: Direction::In,
                created_at: now_ms,
            })?;
        }

        report.admitted += 1;
        Ok(())
    }

    /// ID-2: get-or-create the portal room for the conversation (first-writer-wins).
    /// Returns `(room_id, created)` so the caller can skip step-4a on the create path.
    async fn ensure_portal(
        &self,
        msg: &InboundMessage,
        now_ms: i64,
        report: &mut InboundReport,
    ) -> Result<(String, bool), AdapterError> {
        if let Some(row) = self
            .store
            .get_portal_by_remote(self.cfg.platform, &msg.remote_conversation_id)?
        {
            return Ok((row.matrix_room_id, false));
        }
        let params = PortalParams {
            platform: self.cfg.platform,
            remote_conversation_id: msg.remote_conversation_id.clone(),
            conversation_name: msg.conversation_name.clone(),
            is_group: msg.is_group,
        };
        let req = build_portal_creation_request(&params, &self.cfg.portal);
        let room_id = self.matrix.create_room(&req).await?;
        let committed = commit_portal(
            self.store.as_ref(),
            &CommitPortalParams {
                platform: self.cfg.platform,
                remote_conversation_id: msg.remote_conversation_id.clone(),
                matrix_room_id: room_id,
                created_at: now_ms,
            },
        )?;
        if committed.created {
            report.portals_created += 1;
        }
        Ok((committed.row.matrix_room_id, committed.created))
    }

    /// G.1 step 4a: diff the desired roster (`portal.auto_invite_users`) against the
    /// room's current members and re-invite whoever is missing — the DSH-Movie
    /// service bot uncapped, human operators with a capped/cooldown backoff, and a
    /// banned member never. Pure decision lives in [`MembershipReconciler`]; this
    /// method only runs the `get_members` / `invite` calls against the injectable
    /// [`MatrixClient`] and tallies the report. A no-op when the roster is empty.
    async fn reconcile_membership(
        &self,
        room_id: &str,
        now_ms: i64,
        report: &mut InboundReport,
    ) -> Result<(), AdapterError> {
        let desired: Vec<String> = self
            .cfg
            .portal
            .auto_invite_users
            .iter()
            .map(|(mxid, _)| mxid.clone())
            .collect();
        if desired.is_empty() {
            return Ok(());
        }
        let current = self.matrix.get_members(room_id).await?;
        let plan = self.reconciler.plan(room_id, &desired, &current, now_ms);
        for user_id in &plan.invite {
            self.matrix.invite(room_id, user_id).await?;
            report.members_reinvited += 1;
        }
        report.membership_alerts += plan.alerts.len();
        Ok(())
    }

    /// ID-1: get-or-provision the sender's ghost (identity-asserted, idempotent).
    async fn ensure_ghost(
        &self,
        msg: &InboundMessage,
        now_ms: i64,
        report: &mut InboundReport,
    ) -> Result<String, AdapterError> {
        let profile = GhostProfile {
            display_name: msg.sender_name.clone(),
            avatar_url: msg.sender_avatar_url.clone(),
        };
        let prov = build_ghost_provisioning(
            self.cfg.platform,
            &msg.remote_sender_id,
            &self.cfg.homeserver,
            &profile,
        );
        // Best-effort idempotent provisioning: an existing ghost/profile is fine.
        let _ = self.matrix.register_user(&prov.register).await;
        let _ = self
            .matrix
            .set_display_name(&prov.mxid, &prov.display_name)
            .await;
        if let Some(mxc) = prov
            .avatar_url
            .as_deref()
            .filter(|a| a.starts_with("mxc://"))
        {
            let _ = self.matrix.set_avatar_url(&prov.mxid, mxc).await;
        }
        let committed = commit_ghost(
            self.store.as_ref(),
            &CommitGhostParams {
                platform: self.cfg.platform,
                remote_user_id: msg.remote_sender_id.clone(),
                matrix_user_id: prov.mxid.clone(),
                display_name: prov.display_name.clone(),
                avatar_url: prov.avatar_url.clone(),
                now_ms,
            },
        )?;
        if committed.created {
            report.ghosts_created += 1;
        }
        Ok(committed.row.matrix_user_id)
    }

    /// F.1/F.3: gate + upload each attachment, then resolve text/media/notices.
    async fn build_emit_plan(
        &self,
        msg: &InboundMessage,
        ghost_mxid: &str,
    ) -> Result<EmitPlan, AdapterError> {
        let mut injections: Vec<AttachmentInjection> = Vec::new();
        let mut media_events: Vec<Value> = Vec::new();

        if let Some(media) = &msg.media {
            for att in media {
                let size = att.data.len() as i64;
                let code = gate_code(&check_media_size(size, &self.cfg.media)).or_else(|| {
                    gate_code(&check_mime_allowed(Some(&att.mime_type), &self.cfg.media))
                });
                let failure = match code {
                    Some(c) => Some(c),
                    None => match self
                        .matrix
                        .upload_media(ghost_mxid, &att.mime_type, &att.data)
                        .await
                    {
                        Ok(mxc) => {
                            media_events.push(json!({
                                "msgtype": msg_type_for_mime(&att.mime_type),
                                "body": att.filename,
                                "url": mxc,
                                "info": { "mimetype": att.mime_type, "size": size },
                            }));
                            None
                        }
                        Err(_) => Some(MediaFailureCode::UploadFailed),
                    },
                };
                injections.push(AttachmentInjection {
                    filename: att.filename.clone(),
                    failure,
                    thumbnail_failed: None,
                    remote_message_id: Some(msg.remote_message_id.clone()),
                    size_bytes: Some(size),
                    limit_bytes: Some(self.cfg.media.max_bytes),
                });
            }
        }

        let resolved = resolve_media_failure(&MediaFailureInput {
            direction: MediaDirection::Inbound,
            text: msg.text.clone(),
            attachments: injections,
            config: None,
        });

        // Order: text/passthrough, then successful media, then F.3 notices.
        let mut events: Vec<Value> = Vec::new();
        let mut notices: Vec<Value> = Vec::new();
        for ev in resolved.events {
            match ev {
                ResolvedEvent::Text { content } => {
                    events.push(self.build_text_content(msg, &content.body));
                }
                ResolvedEvent::Passthrough { content } => {
                    events.push(json!({ "msgtype": content.msgtype, "body": content.body }));
                }
                ResolvedEvent::Notice { content } => {
                    notices.push(serde_json::to_value(content).unwrap_or_else(|_| json!({})));
                }
            }
        }
        events.extend(media_events);
        events.extend(notices);

        Ok(EmitPlan {
            events,
            media_failures: resolved.media_failures,
        })
    }

    /// Build the `m.text` content: sender prefix (G.4/TEXT-4) + reply relation
    /// (QUOTE-1) or the unmapped-reference fallback line (QUOTE-2).
    fn build_text_content(&self, msg: &InboundMessage, body: &str) -> Value {
        let prefixed = format_outbound(body, &msg.sender_name, msg.is_group, &self.cfg.prefix);
        let mut final_body = prefixed.clone();
        let mut relates: Option<Value> = None;

        if let Some(reply_id) = &msg.reply_to_remote_message_id {
            let mapped = self
                .store
                .get_matrix_event_id(self.cfg.platform, reply_id)
                .ok()
                .flatten();
            match mapped {
                Some(eid) => {
                    relates =
                        build_in_reply_to(Some(&eid)).and_then(|r| serde_json::to_value(r).ok());
                }
                None => {
                    let line = quote_fallback_line(None, None);
                    final_body = format!("{line}\n{prefixed}");
                }
            }
        }

        let mut content = json!({ "msgtype": "m.text", "body": final_body });
        if let Some(rel) = relates {
            content["m.relates_to"] = rel;
        }
        content
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::backend::{BackendMedia, BackendStatusEvent, QrEvent};
    use crate::adapter::fake_backend::FakeWechatBackend;
    use crate::core::types::MediaAttachment;
    use crate::matrix::client::{Call, FakeMatrixClient, MemberState, Membership};
    use crate::persist::SqliteMappingStore;

    const NOW: i64 = 1_700_000_000_000;

    fn raw_dm(id: &str, text: Option<&str>, created_at: Option<f64>) -> BackendMessage {
        BackendMessage {
            conversation_id: "wxid_alice".into(),
            conversation_name: Some("Alice".into()),
            conversation_type: None,
            sender_id: "wxid_alice".into(),
            sender_name: Some("Alice".into()),
            sender_avatar_url: None,
            message_id: id.into(),
            created_at,
            text: text.map(|s| s.to_string()),
            reply_to_message_id: None,
            mentions_self: false,
            quote_to_self: false,
            media: vec![],
        }
    }

    fn build(
        cfg: AdapterConfig,
        backend: &Arc<FakeWechatBackend>,
        matrix: &Arc<FakeMatrixClient>,
        store: SqliteMappingStore,
    ) -> WechatAdapter {
        WechatAdapter::new(cfg, backend.clone(), matrix.clone(), Box::new(store))
    }

    fn sent_events(calls: &[Call]) -> Vec<Value> {
        calls
            .iter()
            .filter_map(|c| match c {
                Call::SendEvent(_, _, _, v) => Some(v.clone()),
                _ => None,
            })
            .collect()
    }

    fn has_create_room(calls: &[Call]) -> bool {
        calls.iter().any(|c| matches!(c, Call::CreateRoom(_)))
    }

    #[tokio::test]
    async fn synthetic_dm_text_smoke() {
        let backend = Arc::new(FakeWechatBackend::new());
        backend.push_event(BackendEvent::Message(raw_dm(
            "m1",
            Some("hello"),
            Some(NOW as f64),
        )));
        let matrix = Arc::new(FakeMatrixClient::new());
        let adapter = build(
            AdapterConfig::default(),
            &backend,
            &matrix,
            SqliteMappingStore::in_memory().unwrap(),
        );

        let report = adapter.run_once(NOW).await.unwrap();
        assert_eq!(report.messages, 1);
        assert_eq!(report.admitted, 1);
        assert_eq!(report.dropped, 0);
        assert_eq!(report.portals_created, 1);
        assert_eq!(report.ghosts_created, 1);
        assert_eq!(report.emitted_events, 1);

        let events = sent_events(&matrix.calls());
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["msgtype"], "m.text");
        assert_eq!(events[0]["body"], "hello"); // DM: no sender prefix
        assert!(has_create_room(&matrix.calls()));

        // QUOTE-1 mapping + portal/ghost rows persisted.
        let store = adapter.store.as_ref();
        assert!(store
            .get_portal_by_remote(Platform::WechatPersonal, "wxid_alice")
            .unwrap()
            .is_some());
        assert!(store
            .get_ghost(Platform::WechatPersonal, "wxid_alice")
            .unwrap()
            .is_some());
        assert!(store
            .get_matrix_event_id(Platform::WechatPersonal, "m1")
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    async fn duplicate_within_a_batch_is_dropped() {
        let backend = Arc::new(FakeWechatBackend::new());
        backend.push_event(BackendEvent::Message(raw_dm(
            "m1",
            Some("hi"),
            Some(NOW as f64),
        )));
        backend.push_event(BackendEvent::Message(raw_dm(
            "m1",
            Some("hi"),
            Some(NOW as f64),
        )));
        let matrix = Arc::new(FakeMatrixClient::new());
        let adapter = build(
            AdapterConfig::default(),
            &backend,
            &matrix,
            SqliteMappingStore::in_memory().unwrap(),
        );

        let report = adapter.run_once(NOW).await.unwrap();
        assert_eq!(report.admitted, 1);
        assert_eq!(report.dropped, 1);
        assert_eq!(report.emitted_events, 1); // emitted once, not twice
    }

    #[tokio::test]
    async fn own_echo_is_dropped() {
        let store = SqliteMappingStore::in_memory().unwrap();
        // Pre-mark the outbound echo of our own send (DEDUP-2).
        Deduper::new(&store)
            .mark_outbound_echo(Platform::WechatPersonal, "m_echo", NOW)
            .unwrap();
        let backend = Arc::new(FakeWechatBackend::new());
        backend.push_event(BackendEvent::Message(raw_dm(
            "m_echo",
            Some("mine"),
            Some(NOW as f64),
        )));
        let matrix = Arc::new(FakeMatrixClient::new());
        let adapter = build(AdapterConfig::default(), &backend, &matrix, store);

        let report = adapter.run_once(NOW).await.unwrap();
        assert_eq!(report.admitted, 0);
        assert_eq!(report.dropped, 1);
        assert!(sent_events(&matrix.calls()).is_empty());
    }

    #[tokio::test]
    async fn group_requires_mention_when_configured() {
        let mut no_mention = raw_dm("g1", Some(" chatter "), Some(NOW as f64));
        no_mention.conversation_id = "12345@chatroom".into();
        no_mention.sender_id = "wxid_bob".into();
        no_mention.mentions_self = false;
        let mut mentioned = raw_dm("g2", Some(" hey bot "), Some(NOW as f64));
        mentioned.conversation_id = "12345@chatroom".into();
        mentioned.sender_id = "wxid_bob".into();
        mentioned.sender_name = Some("Bob".into());
        mentioned.mentions_self = true;

        let backend = Arc::new(FakeWechatBackend::new());
        backend.push_event(BackendEvent::Message(no_mention));
        backend.push_event(BackendEvent::Message(mentioned));
        let matrix = Arc::new(FakeMatrixClient::new());
        let cfg = AdapterConfig {
            group_mode: GroupMode::MentionOnly,
            ..Default::default()
        };
        let adapter = build(
            cfg,
            &backend,
            &matrix,
            SqliteMappingStore::in_memory().unwrap(),
        );

        let report = adapter.run_once(NOW).await.unwrap();
        assert_eq!(report.dropped, 1); // the un-mentioned group message
        assert_eq!(report.admitted, 1); // the mentioned one
        let events = sent_events(&matrix.calls());
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["body"], "[Bob]:  hey bot "); // group sender prefix
    }

    #[tokio::test]
    async fn media_failure_keeps_text_and_adds_notice() {
        let mut raw = raw_dm("m1", Some("see file"), Some(NOW as f64));
        raw.media = vec![BackendMedia {
            mime_type: "image/png".into(),
            filename: "big.png".into(),
            data: vec![0u8; 10],
        }];
        let backend = Arc::new(FakeWechatBackend::new());
        backend.push_event(BackendEvent::Message(raw));
        let matrix = Arc::new(FakeMatrixClient::new());
        let cfg = AdapterConfig {
            media: MediaConfig {
                max_bytes: 2, // force Oversize
                ..default_media_config()
            },
            ..Default::default()
        };
        let adapter = build(
            cfg,
            &backend,
            &matrix,
            SqliteMappingStore::in_memory().unwrap(),
        );

        let report = adapter.run_once(NOW).await.unwrap();
        assert_eq!(report.admitted, 1);
        assert_eq!(report.media_failures, 1);
        assert_eq!(report.emitted_events, 2); // text + notice
        let events = sent_events(&matrix.calls());
        assert_eq!(events[0]["msgtype"], "m.text");
        assert_eq!(events[0]["body"], "see file");
        assert_eq!(events[1]["msgtype"], "m.notice");
        assert_eq!(events[1]["im.matrix_china.media_error"]["code"], "oversize");
    }

    #[tokio::test]
    async fn media_success_emits_an_image_event() {
        let mut raw = raw_dm("m1", None, Some(NOW as f64));
        raw.media = vec![BackendMedia {
            mime_type: "image/png".into(),
            filename: "ok.png".into(),
            data: vec![1u8, 2, 3],
        }];
        let backend = Arc::new(FakeWechatBackend::new());
        backend.push_event(BackendEvent::Message(raw));
        let matrix = Arc::new(FakeMatrixClient::new());
        let adapter = build(
            AdapterConfig::default(),
            &backend,
            &matrix,
            SqliteMappingStore::in_memory().unwrap(),
        );

        let report = adapter.run_once(NOW).await.unwrap();
        assert_eq!(report.media_failures, 0);
        assert_eq!(report.emitted_events, 1);
        let events = sent_events(&matrix.calls());
        assert_eq!(events[0]["msgtype"], "m.image");
        assert_eq!(events[0]["body"], "ok.png");
        assert!(events[0]["url"].as_str().unwrap().starts_with("mxc://"));
    }

    #[tokio::test]
    async fn qr_and_status_events_are_folded_into_the_loop() {
        let dir = tempfile::tempdir().unwrap();
        let backend = Arc::new(FakeWechatBackend::new());
        backend.push_event(BackendEvent::Qr(QrEvent::Generated {
            png: b"qr".to_vec(),
            expires_in_ms: 180_000,
        }));
        backend.push_event(BackendEvent::Status(BackendStatusEvent {
            connected: false,
            accounts: 0,
            logged_out: true,
        }));
        let matrix = Arc::new(FakeMatrixClient::new());
        let cfg = AdapterConfig {
            state_dir: dir.path().to_path_buf(),
            ..Default::default()
        };
        let adapter = build(
            cfg,
            &backend,
            &matrix,
            SqliteMappingStore::in_memory().unwrap(),
        );

        let report = adapter.run_once(NOW).await.unwrap();
        assert_eq!(report.qr_surfaced, 1);
        assert_eq!(report.status_changes, 1);
        assert_eq!(report.logged_out, 1);
        assert!(adapter.qr_store().exists());
    }

    #[tokio::test]
    async fn restart_neither_loses_nor_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("bridge.sqlite");
        let db_str = db.to_str().unwrap().to_string();

        // Session A: process the message, then drop everything (simulate restart).
        {
            let backend = Arc::new(FakeWechatBackend::new());
            backend.push_event(BackendEvent::Message(raw_dm(
                "m1",
                Some("hello"),
                Some(NOW as f64),
            )));
            let matrix = Arc::new(FakeMatrixClient::new());
            let adapter = build(
                AdapterConfig::default(),
                &backend,
                &matrix,
                SqliteMappingStore::open(&db_str).unwrap(),
            );
            let report = adapter.run_once(NOW).await.unwrap();
            assert_eq!(report.admitted, 1);
            assert_eq!(report.portals_created, 1);
            assert_eq!(sent_events(&matrix.calls()).len(), 1);
        }

        // Session B: a redelivery of the SAME message must be deduped (no dup emit)
        // and the portal must be reused (durable mapping survived the restart).
        let backend = Arc::new(FakeWechatBackend::new());
        backend.push_event(BackendEvent::Message(raw_dm(
            "m1",
            Some("hello"),
            Some(NOW as f64),
        )));
        let matrix = Arc::new(FakeMatrixClient::new());
        let adapter = build(
            AdapterConfig::default(),
            &backend,
            &matrix,
            SqliteMappingStore::open(&db_str).unwrap(),
        );
        let report = adapter.run_once(NOW).await.unwrap();
        assert_eq!(report.admitted, 0);
        assert_eq!(report.dropped, 1);
        assert_eq!(report.portals_created, 0);
        assert!(sent_events(&matrix.calls()).is_empty());
        assert!(!has_create_room(&matrix.calls()));
    }

    #[test]
    fn pure_gate_drops_stale_and_future() {
        let cfg = AdapterConfig::default();
        let raw = raw_dm("m1", Some("hi"), None);
        let flags = GateFlags {
            caps_group: true,
            ..Default::default()
        };

        let stale = InboundMessage {
            timestamp: NOW - (16 * 60_000),
            ..normalize_inbound(&raw, Platform::WechatPersonal, NOW)
        };
        assert_eq!(
            gate_inbound(&stale, &raw, NOW, &cfg, &flags),
            Gate::Drop(DropReason::Stale)
        );

        let future = InboundMessage {
            timestamp: NOW + cfg.timestamps.max_future_skew_ms + 1,
            ..normalize_inbound(&raw, Platform::WechatPersonal, NOW)
        };
        assert_eq!(
            gate_inbound(&future, &raw, NOW, &cfg, &flags),
            Gate::Drop(DropReason::FutureSkew)
        );

        let ok = normalize_inbound(&raw, Platform::WechatPersonal, NOW);
        assert_eq!(
            gate_inbound(&ok, &raw, NOW, &cfg, &flags),
            Gate::Admit {
                origin: EventOrigin::Live
            }
        );
    }

    #[test]
    fn media_attachment_is_a_value_type() {
        // Compile-time sanity: MediaAttachment carries raw bytes for the F.1 path.
        let att = MediaAttachment {
            mime_type: "image/png".into(),
            filename: "x.png".into(),
            data: vec![1, 2, 3],
        };
        assert_eq!(att.data.len(), 3);
    }

    #[tokio::test]
    async fn step_4a_reinvites_missing_dsh_bot_on_existing_portal() {
        // Two messages for the SAME conversation: the first creates the portal
        // (create path skips reconcile), the second hits the existing portal and
        // runs G.1 step 4a.
        let backend = Arc::new(FakeWechatBackend::new());
        backend.push_event(BackendEvent::Message(raw_dm(
            "m1",
            Some("one"),
            Some(NOW as f64),
        )));
        backend.push_event(BackendEvent::Message(raw_dm(
            "m2",
            Some("two"),
            Some(NOW as f64),
        )));

        // The DSH-Movie service bot is missing from the room; an operator is present.
        let matrix = Arc::new(
            FakeMatrixClient::new()
                .with_room_id("!portal:localhost")
                .with_members(
                    "!portal:localhost",
                    vec![MemberState {
                        user_id: "@alice:localhost".to_string(),
                        membership: Membership::Join,
                    }],
                ),
        );

        let cfg = AdapterConfig {
            portal: PortalConfig {
                auto_invite_users: vec![
                    ("@dsh-bot:localhost".to_string(), 50),
                    ("@alice:localhost".to_string(), 50),
                ],
                ..default_portal_config()
            },
            reinvite: ReinviteConfig {
                service_accounts: vec!["@dsh-bot:localhost".to_string()],
                ..DEFAULT_REINVITE_CONFIG.clone()
            },
            ..Default::default()
        };
        let adapter = build(
            cfg,
            &backend,
            &matrix,
            SqliteMappingStore::in_memory().unwrap(),
        );

        let report = adapter.run_once(NOW).await.unwrap();
        assert_eq!(report.portals_created, 1);
        assert_eq!(report.admitted, 2);
        // The missing service bot is re-invited on the existing-portal pass; the
        // present operator is not.
        assert_eq!(report.members_reinvited, 1);
        let invites: Vec<(String, String)> = matrix
            .calls()
            .iter()
            .filter_map(|c| match c {
                Call::Invite(room, user) => Some((room.clone(), user.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(
            invites,
            vec![(
                "!portal:localhost".to_string(),
                "@dsh-bot:localhost".to_string()
            )]
        );
    }
}
