//! Portal / ghost provisioning (DESIGN.md Part E.2 + G.1 steps 4/5, AMSS
//! ID-1/ID-2/PORTAL-STATE-*). A native Rust projection of
//! `packages/core/src/provisioning.ts`. Pure logic: builds the create-room request
//! and ghost-provisioning payloads with the fixed E.2 settings, and commits the
//! resulting bijections into a [`MappingStore`] (first-writer-wins, idempotent).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::persist::store::{GhostRow, MappingStore, PortalRow, StoreResult};

use super::ids::{ghost_localpart, ghost_mxid};
use super::registration::platform_label;
use super::sanitize::{sanitize_remote_string, SanitizeOptions};
use super::types::Platform;

/// Display label used in room names (E.2 `WeChat · <name>`).
fn display_label(platform: Platform) -> &'static str {
    match platform {
        Platform::WechatPersonal => "WeChat",
        Platform::Wecom => "WeCom",
        Platform::Dingtalk => "DingTalk",
    }
}

/// Neutral room name when `neutral_room_names` is on (Part J nuance 1).
pub const NEUTRAL_ROOM_NAME: &str = "Matrix China Portal";

/// E.2 `m.room.power_levels` content override.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PowerLevels {
    pub ban: i64,
    pub kick: i64,
    pub invite: i64,
    pub redact: i64,
    pub events_default: i64,
    pub state_default: i64,
    pub users_default: i64,
    pub users: BTreeMap<String, i64>,
}

/// Portal provisioning config (E.2 fixed settings + auto-invite map).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortalConfig {
    pub homeserver: String,
    pub bridge_version: String,
    /// Opacity mode: platform null + neutral room name (PORTAL-STATE-2).
    pub neutral_room_names: bool,
    /// Emit the `im.matrix_china.portal` state event (default on).
    pub emit_portal_state: bool,
    pub as_bot_mxid: String,
    /// Ordered MXID → power-level map (DSH bot + human operators); order drives
    /// the `invite` list (insertion order, matching `Object.keys` in the TS).
    pub auto_invite_users: Vec<(String, i64)>,
    pub history_visibility: String,
    pub join_rules: String,
    pub guest_access: String,
}

/// The E.2 default portal config.
pub fn default_portal_config() -> PortalConfig {
    PortalConfig {
        homeserver: "localhost".to_string(),
        bridge_version: "0.0.0".to_string(),
        neutral_room_names: false,
        emit_portal_state: true,
        as_bot_mxid: "@matrix-china-wechat:localhost".to_string(),
        auto_invite_users: vec![],
        history_visibility: "shared".to_string(),
        join_rules: "invite".to_string(),
        guest_access: "forbidden".to_string(),
    }
}

/// The `im.matrix_china.portal` state content (PORTAL-STATE-*).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortalStateContent {
    pub platform: Option<String>,
    pub remote_conversation_id: String,
    pub is_group: bool,
    pub bridge_version: String,
}

/// One `initial_state` entry of a create-room request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InitialStateEvent {
    #[serde(rename = "type")]
    pub event_type: String,
    pub state_key: String,
    pub content: Value,
}

/// The `POST /_matrix/client/v3/createRoom` request body (E.2 fixed state).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateRoomRequest {
    pub preset: String,
    pub visibility: String,
    pub name: String,
    pub topic: String,
    pub power_level_content_override: PowerLevels,
    pub initial_state: Vec<InitialStateEvent>,
    pub invite: Vec<String>,
    /// Optional canonical alias localpart (M6/I.11 control room). When present the
    /// homeserver registers `#<room_alias_name>:<domain>` for the new room; the
    /// bridge reserves this alias namespace so Synapse pushes control-room events
    /// to the appservice. Portals omit it (E.2 — no canonical alias).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room_alias_name: Option<String>,
}

/// The remote conversation a portal mirrors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortalParams {
    pub platform: Platform,
    pub remote_conversation_id: String,
    pub conversation_name: String,
    pub is_group: bool,
}

/// E.2 fixed power levels: AS bot 100 (creator), DSH bot + operators per map.
pub fn build_power_levels(cfg: &PortalConfig) -> PowerLevels {
    let mut users: BTreeMap<String, i64> = BTreeMap::new();
    users.insert(cfg.as_bot_mxid.clone(), 100);
    for (mxid, pl) in &cfg.auto_invite_users {
        users.insert(mxid.clone(), *pl);
    }
    PowerLevels {
        ban: 50,
        kick: 50,
        invite: 50,
        redact: 50,
        events_default: 0,
        state_default: 50,
        users_default: 0,
        users,
    }
}

/// PORTAL-STATE-2: platform is null under `neutral_room_names`.
pub fn build_portal_state_content(params: &PortalParams, cfg: &PortalConfig) -> PortalStateContent {
    PortalStateContent {
        platform: if cfg.neutral_room_names {
            None
        } else {
            Some(platform_label(params.platform).to_string())
        },
        remote_conversation_id: params.remote_conversation_id.clone(),
        is_group: params.is_group,
        bridge_version: cfg.bridge_version.clone(),
    }
}

/// E.2 `m.room.name`: `<Label> · <sanitizedName>`, or neutral under opacity.
pub fn build_room_name(params: &PortalParams, cfg: &PortalConfig) -> String {
    if cfg.neutral_room_names {
        return NEUTRAL_ROOM_NAME.to_string();
    }
    let safe = sanitize_remote_string(
        &params.conversation_name,
        &SanitizeOptions {
            max_length: 100,
            guard_prefix: false,
            html_escape: false,
            empty_fallback: params.remote_conversation_id.clone(),
        },
    );
    format!("{} \u{00b7} {}", display_label(params.platform), safe)
}

/// E.2 `m.room.topic`: `<platform> · <remoteConversationId>` (correlation).
pub fn build_room_topic(params: &PortalParams) -> String {
    format!(
        "{} \u{00b7} {}",
        platform_label(params.platform),
        params.remote_conversation_id
    )
}

/// Full create-room request with the fixed E.2 state (encryption NOT enabled).
pub fn build_portal_creation_request(
    params: &PortalParams,
    cfg: &PortalConfig,
) -> CreateRoomRequest {
    let mut initial_state = vec![
        InitialStateEvent {
            event_type: "m.room.history_visibility".to_string(),
            state_key: String::new(),
            content: serde_json::json!({ "history_visibility": cfg.history_visibility }),
        },
        InitialStateEvent {
            event_type: "m.room.join_rules".to_string(),
            state_key: String::new(),
            content: serde_json::json!({ "join_rule": cfg.join_rules }),
        },
        InitialStateEvent {
            event_type: "m.room.guest_access".to_string(),
            state_key: String::new(),
            content: serde_json::json!({ "guest_access": cfg.guest_access }),
        },
    ];
    if cfg.emit_portal_state {
        initial_state.push(InitialStateEvent {
            event_type: "im.matrix_china.portal".to_string(),
            state_key: String::new(),
            content: serde_json::to_value(build_portal_state_content(params, cfg))
                .expect("PortalStateContent serializes"),
        });
    }
    CreateRoomRequest {
        preset: "private_chat".to_string(),
        visibility: "private".to_string(),
        name: build_room_name(params, cfg),
        topic: build_room_topic(params),
        power_level_content_override: build_power_levels(cfg),
        initial_state,
        invite: cfg
            .auto_invite_users
            .iter()
            .map(|(mxid, _)| mxid.clone())
            .collect(),
        room_alias_name: None,
    }
}

// -- M6/I.11 control-room provisioning -------------------------------------

/// Parameters for creating a bridge-owned control room (I.11).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlRoomParams {
    /// Canonical alias localpart (`matrix-china-<label>-control`).
    pub alias_localpart: String,
    /// Operator MXIDs to invite (and grant the write power level).
    pub admins: Vec<String>,
    /// PL minimum for read/write commands (`control_room_min_pl_write`, default 50).
    pub min_pl_write: i64,
}

/// Best-effort platform label recovery from a control-room alias localpart.
fn platform_from_alias(alias_localpart: &str) -> Option<Platform> {
    for p in [
        Platform::WechatPersonal,
        Platform::Wecom,
        Platform::Dingtalk,
    ] {
        if alias_localpart == format!("matrix-china-{}-control", display_label(p).to_lowercase()) {
            return Some(p);
        }
    }
    None
}

/// I.11: build the create-room request for a bridge-owned control room. Invite-only
/// and private; the AS bot is the creator at PL 100; every configured admin is
/// invited and raised to at least `min_pl_write` so their commands clear the PL
/// gate. The canonical alias is registered so Synapse pushes control-room events to
/// the appservice (a `users`-only namespace would NOT deliver an operator's
/// `!status`).
pub fn build_control_room_creation_request(
    params: &ControlRoomParams,
    cfg: &PortalConfig,
) -> CreateRoomRequest {
    let mut users: BTreeMap<String, i64> = BTreeMap::new();
    users.insert(cfg.as_bot_mxid.clone(), 100);
    for admin in &params.admins {
        let current = users.get(admin).copied().unwrap_or(0);
        users.insert(admin.clone(), current.max(params.min_pl_write));
    }
    let label = platform_from_alias(&params.alias_localpart)
        .map(display_label)
        .unwrap_or("Bridge");
    CreateRoomRequest {
        preset: "private_chat".to_string(),
        visibility: "private".to_string(),
        name: format!("{label} Control Room"),
        topic: "matrix-china bridge operator control room".to_string(),
        power_level_content_override: PowerLevels {
            ban: 50,
            kick: 50,
            invite: 50,
            redact: 50,
            events_default: 0,
            state_default: 50,
            users_default: 0,
            users,
        },
        initial_state: vec![
            InitialStateEvent {
                event_type: "m.room.history_visibility".to_string(),
                state_key: String::new(),
                content: serde_json::json!({ "history_visibility": cfg.history_visibility }),
            },
            InitialStateEvent {
                event_type: "m.room.join_rules".to_string(),
                state_key: String::new(),
                content: serde_json::json!({ "join_rule": "invite" }),
            },
            InitialStateEvent {
                event_type: "m.room.guest_access".to_string(),
                state_key: String::new(),
                content: serde_json::json!({ "guest_access": "forbidden" }),
            },
        ],
        invite: params.admins.clone(),
        room_alias_name: Some(params.alias_localpart.clone()),
    }
}

/// Remote profile fields for a ghost.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GhostProfile {
    pub display_name: String,
    pub avatar_url: Option<String>,
}

/// The `m.login.application_service` register body (E.1 hand-rolled fallback).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GhostRegister {
    #[serde(rename = "type")]
    pub register_type: String,
    pub username: String,
}

/// ID-1 deterministic ghost provisioning payloads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GhostProvisioning {
    pub mxid: String,
    pub localpart: String,
    pub register: GhostRegister,
    pub display_name: String,
    pub avatar_url: Option<String>,
}

/// ID-1: deterministic ghost MXID + register/profile payloads.
pub fn build_ghost_provisioning(
    platform: Platform,
    remote_user_id: &str,
    homeserver: &str,
    profile: &GhostProfile,
) -> GhostProvisioning {
    let lp = ghost_localpart(platform, remote_user_id);
    let display_name = sanitize_remote_string(
        &profile.display_name,
        &SanitizeOptions {
            max_length: 100,
            guard_prefix: false,
            html_escape: false,
            empty_fallback: lp.clone(), // SANITIZE-7
        },
    );
    GhostProvisioning {
        mxid: ghost_mxid(platform, remote_user_id, homeserver),
        localpart: lp.clone(),
        register: GhostRegister {
            register_type: "m.login.application_service".to_string(),
            username: lp,
        },
        display_name,
        avatar_url: profile.avatar_url.clone(),
    }
}

/// Params for [`commit_portal`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitPortalParams {
    pub platform: Platform,
    pub remote_conversation_id: String,
    pub matrix_room_id: String,
    pub created_at: i64,
}

/// Result of [`commit_portal`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitPortalResult {
    pub row: PortalRow,
    /// True when THIS caller's room id won (first writer).
    pub created: bool,
}

/// ID-2: commit the `(platform, remoteConversationId) ↔ roomId` bijection. The
/// store's upsert is first-writer-wins, so concurrent racers converge on one row.
pub fn commit_portal(
    store: &dyn MappingStore,
    params: &CommitPortalParams,
) -> StoreResult<CommitPortalResult> {
    let row = store.upsert_portal(&PortalRow {
        platform: params.platform,
        remote_conversation_id: params.remote_conversation_id.clone(),
        matrix_room_id: params.matrix_room_id.clone(),
        created_at: params.created_at,
    })?;
    Ok(CommitPortalResult {
        created: row.matrix_room_id == params.matrix_room_id,
        row,
    })
}

/// Params for [`commit_ghost`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitGhostParams {
    pub platform: Platform,
    pub remote_user_id: String,
    pub matrix_user_id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub now_ms: i64,
}

/// Result of [`commit_ghost`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitGhostResult {
    pub row: GhostRow,
    pub created: bool,
}

/// ID-1: commit the ghost bijection (keeps first `matrix_user_id`, refreshes profile).
pub fn commit_ghost(
    store: &dyn MappingStore,
    params: &CommitGhostParams,
) -> StoreResult<CommitGhostResult> {
    let existing = store.get_ghost(params.platform, &params.remote_user_id)?;
    let row = store.upsert_ghost(&GhostRow {
        platform: params.platform,
        remote_user_id: params.remote_user_id.clone(),
        matrix_user_id: params.matrix_user_id.clone(),
        display_name: params.display_name.clone(),
        avatar_url: params.avatar_url.clone(),
        updated_at: params.now_ms,
        last_seen_at: params.now_ms,
    })?;
    Ok(CommitGhostResult {
        created: existing.is_none(),
        row,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persist::SqliteMappingStore;

    fn params() -> PortalParams {
        PortalParams {
            platform: Platform::Dingtalk,
            remote_conversation_id: "cidXYZ".to_string(),
            conversation_name: "Team Chat".to_string(),
            is_group: true,
        }
    }

    fn cfg() -> PortalConfig {
        PortalConfig {
            homeserver: "example.com".to_string(),
            bridge_version: "1.2.3".to_string(),
            as_bot_mxid: "@matrix-china-dingtalk:example.com".to_string(),
            auto_invite_users: vec![
                ("@dsh-movie-bot:example.com".to_string(), 50),
                ("@alice:example.com".to_string(), 50),
            ],
            ..default_portal_config()
        }
    }

    #[test]
    fn power_levels_as_bot_100_invite_map_applied() {
        let pl = build_power_levels(&cfg());
        assert_eq!(pl.ban, 50);
        assert_eq!(pl.events_default, 0);
        assert_eq!(pl.state_default, 50);
        assert_eq!(pl.users_default, 0);
        assert_eq!(pl.users["@matrix-china-dingtalk:example.com"], 100);
        assert_eq!(pl.users["@dsh-movie-bot:example.com"], 50);
        assert_eq!(pl.users["@alice:example.com"], 50);
    }

    #[test]
    fn portal_state_content_carries_label_and_correlation() {
        assert_eq!(
            build_portal_state_content(&params(), &cfg()),
            PortalStateContent {
                platform: Some("dingtalk".to_string()),
                remote_conversation_id: "cidXYZ".to_string(),
                is_group: true,
                bridge_version: "1.2.3".to_string(),
            }
        );
    }

    #[test]
    fn portal_state_platform_null_under_neutral_names() {
        let c = PortalConfig {
            neutral_room_names: true,
            ..cfg()
        };
        assert!(build_portal_state_content(&params(), &c).platform.is_none());
    }

    #[test]
    fn room_name_sanitizes_remote_conversation_name() {
        let p = PortalParams {
            conversation_name: "Evil\u{202e}Name\u{0007}  here".to_string(),
            ..params()
        };
        let name = build_room_name(&p, &cfg());
        assert_eq!(name, "DingTalk \u{00b7} EvilName here");
        assert!(!name.contains('\u{202e}'));
    }

    #[test]
    fn empty_name_falls_back_to_remote_conversation_id() {
        let p = PortalParams {
            conversation_name: "   ".to_string(),
            ..params()
        };
        assert_eq!(build_room_name(&p, &cfg()), "DingTalk \u{00b7} cidXYZ");
    }

    #[test]
    fn neutral_mode_uses_fixed_room_name() {
        let c = PortalConfig {
            neutral_room_names: true,
            ..cfg()
        };
        assert_eq!(build_room_name(&params(), &c), NEUTRAL_ROOM_NAME);
    }

    #[test]
    fn portal_creation_request_has_fixed_e2_state() {
        let req = build_portal_creation_request(&params(), &cfg());
        assert_eq!(req.preset, "private_chat");
        assert_eq!(req.visibility, "private");
        assert_eq!(
            req.invite,
            vec![
                "@dsh-movie-bot:example.com".to_string(),
                "@alice:example.com".to_string()
            ]
        );
        let types: Vec<&str> = req
            .initial_state
            .iter()
            .map(|e| e.event_type.as_str())
            .collect();
        assert!(types.contains(&"m.room.history_visibility"));
        assert!(types.contains(&"m.room.join_rules"));
        assert!(types.contains(&"m.room.guest_access"));
        assert!(types.contains(&"im.matrix_china.portal"));
        assert!(!types.contains(&"m.room.encryption"));
        let hv = req
            .initial_state
            .iter()
            .find(|e| e.event_type == "m.room.history_visibility")
            .unwrap();
        assert_eq!(hv.content["history_visibility"], "shared");
        let jr = req
            .initial_state
            .iter()
            .find(|e| e.event_type == "m.room.join_rules")
            .unwrap();
        assert_eq!(jr.content["join_rule"], "invite");
    }

    #[test]
    fn emit_portal_state_false_omits_marker() {
        let c = PortalConfig {
            emit_portal_state: false,
            ..cfg()
        };
        let req = build_portal_creation_request(&params(), &c);
        assert!(!req
            .initial_state
            .iter()
            .any(|e| e.event_type == "im.matrix_china.portal"));
    }

    #[test]
    fn portal_creation_request_omits_alias() {
        let req = build_portal_creation_request(&params(), &cfg());
        assert!(req.room_alias_name.is_none());
    }

    #[test]
    fn control_room_request_is_private_invite_only_with_alias() {
        let c = cfg();
        let req = build_control_room_creation_request(
            &ControlRoomParams {
                alias_localpart: "matrix-china-wecom-control".to_string(),
                admins: vec!["@alice:example.com".to_string()],
                min_pl_write: 50,
            },
            &c,
        );
        assert_eq!(req.preset, "private_chat");
        assert_eq!(req.visibility, "private");
        assert_eq!(req.name, "WeCom Control Room");
        assert_eq!(
            req.room_alias_name.as_deref(),
            Some("matrix-china-wecom-control")
        );
        assert_eq!(req.invite, vec!["@alice:example.com".to_string()]);
        assert_eq!(
            req.power_level_content_override.users["@matrix-china-dingtalk:example.com"],
            100
        );
        assert_eq!(
            req.power_level_content_override.users["@alice:example.com"],
            50
        );
        let types: Vec<&str> = req
            .initial_state
            .iter()
            .map(|e| e.event_type.as_str())
            .collect();
        assert!(!types.contains(&"im.matrix_china.portal"));
        let jr = req
            .initial_state
            .iter()
            .find(|e| e.event_type == "m.room.join_rules")
            .unwrap();
        assert_eq!(jr.content["join_rule"], "invite");
    }

    #[test]
    fn control_room_recovers_platform_label_and_falls_back_to_bridge() {
        let c = cfg();
        let dt = build_control_room_creation_request(
            &ControlRoomParams {
                alias_localpart: "matrix-china-dingtalk-control".to_string(),
                admins: vec![],
                min_pl_write: 50,
            },
            &c,
        );
        assert_eq!(dt.name, "DingTalk Control Room");
        let unknown = build_control_room_creation_request(
            &ControlRoomParams {
                alias_localpart: "matrix-china-mystery-control".to_string(),
                admins: vec![],
                min_pl_write: 50,
            },
            &c,
        );
        assert_eq!(unknown.name, "Bridge Control Room");
    }

    #[test]
    fn control_room_raises_admin_to_configured_min_pl() {
        let c = cfg();
        let req = build_control_room_creation_request(
            &ControlRoomParams {
                alias_localpart: "matrix-china-wecom-control".to_string(),
                admins: vec!["@alice:example.com".to_string()],
                min_pl_write: 75,
            },
            &c,
        );
        assert_eq!(
            req.power_level_content_override.users["@alice:example.com"],
            75
        );
    }

    #[test]
    fn ghost_provisioning_mxid_and_register_body() {
        let g = build_ghost_provisioning(
            Platform::Dingtalk,
            "user/01",
            "example.com",
            &GhostProfile {
                display_name: "Alice".to_string(),
                avatar_url: None,
            },
        );
        assert_eq!(
            g.mxid,
            ghost_mxid(Platform::Dingtalk, "user/01", "example.com")
        );
        assert_eq!(g.register.register_type, "m.login.application_service");
        assert_eq!(g.register.username, g.localpart);
        assert_eq!(g.display_name, "Alice");
        assert!(g.avatar_url.is_none());
    }

    #[test]
    fn ghost_empty_display_name_falls_back_to_localpart() {
        let g = build_ghost_provisioning(
            Platform::Wecom,
            "u9",
            "example.com",
            &GhostProfile {
                display_name: String::new(),
                avatar_url: None,
            },
        );
        assert_eq!(g.display_name, g.localpart);
    }

    #[test]
    fn commit_portal_first_writer_wins() {
        let store = SqliteMappingStore::in_memory().unwrap();
        let a = commit_portal(
            &store,
            &CommitPortalParams {
                platform: Platform::Dingtalk,
                remote_conversation_id: "cid".to_string(),
                matrix_room_id: "!A:example.com".to_string(),
                created_at: 1,
            },
        )
        .unwrap();
        assert!(a.created);
        assert_eq!(a.row.matrix_room_id, "!A:example.com");
        let b = commit_portal(
            &store,
            &CommitPortalParams {
                platform: Platform::Dingtalk,
                remote_conversation_id: "cid".to_string(),
                matrix_room_id: "!B:example.com".to_string(),
                created_at: 2,
            },
        )
        .unwrap();
        assert!(!b.created);
        assert_eq!(b.row.matrix_room_id, "!A:example.com");
        assert_eq!(store.portal_count().unwrap(), 1);
    }

    #[test]
    fn commit_ghost_reports_created_once_keeps_first_mxid() {
        let store = SqliteMappingStore::in_memory().unwrap();
        let first = commit_ghost(
            &store,
            &CommitGhostParams {
                platform: Platform::Wecom,
                remote_user_id: "u1".to_string(),
                matrix_user_id: "@wc_u1:example.com".to_string(),
                display_name: "Old".to_string(),
                avatar_url: None,
                now_ms: 10,
            },
        )
        .unwrap();
        assert!(first.created);
        let second = commit_ghost(
            &store,
            &CommitGhostParams {
                platform: Platform::Wecom,
                remote_user_id: "u1".to_string(),
                matrix_user_id: "@wc_u1_DIFFERENT:example.com".to_string(),
                display_name: "New".to_string(),
                avatar_url: Some("mxc://x/y".to_string()),
                now_ms: 20,
            },
        )
        .unwrap();
        assert!(!second.created);
        assert_eq!(second.row.matrix_user_id, "@wc_u1:example.com");
        assert_eq!(second.row.display_name, "New");
        assert_eq!(second.row.avatar_url.as_deref(), Some("mxc://x/y"));
    }
}
