//! Bridge configuration (DESIGN.md Part L M4, docs/QUICK_START.md Security fail-closed posture).
//!
//! [`BridgeConfig::from_env`] reads the operator's environment and FAILS CLOSED:
//! any missing/empty required secret or unparseable value is a hard
//! [`ConfigError`], which `main.rs` maps to `EX_CONFIG` (78, sysexits.h) rather
//! than booting an under-configured bridge.
//!
//! Personal WeChat is PERMANENTLY EXPERIMENTAL (ToS/ban risk): it stays gated
//! behind `allow_personal_wechat` (default **off**). A live backend may only be
//! requested when the gate is explicitly enabled; otherwise the bridge runs the
//! offline/synthetic path only ([`BridgeConfig::assert_live_allowed`]).

use std::collections::HashMap;
use std::path::PathBuf;

use crate::adapter::policy::PolicyConfig;
use crate::core::types::{GroupMode, Platform};

/// `EX_CONFIG` from sysexits.h — the fail-closed exit code for a bad config.
pub const EX_CONFIG: i32 = 78;

/// The default appservice id / AS-bot namespace for the WeChat bridge.
pub const DEFAULT_AS_ID: &str = "matrix-china-wechat";
/// The default AS receiver bind address (loopback only — never public).
pub const DEFAULT_BIND_ADDR: &str = "127.0.0.1:9001";
/// The default homeserver `server_name`.
pub const DEFAULT_HOMESERVER: &str = "localhost";

/// Errors surfaced while loading [`BridgeConfig`].
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ConfigError {
    /// A required variable was absent or empty.
    #[error("missing required config: {0}")]
    Missing(&'static str),
    /// A variable was present but could not be parsed.
    #[error("invalid config {key}={value:?}: {reason}")]
    Invalid {
        key: &'static str,
        value: String,
        reason: &'static str,
    },
    /// A live personal-WeChat backend was requested while the gate is off.
    #[error("personal-WeChat is gated behind allow_personal_wechat (off); live backend refused")]
    Gated,
}

/// The fully-resolved bridge configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeConfig {
    /// Always [`Platform::WechatPersonal`] for this crate.
    pub platform: Platform,
    /// Homeserver `server_name` (used to build MXIDs).
    pub homeserver: String,
    /// The appservice id (`matrix-china-wechat`).
    pub as_id: String,
    /// The `hs_token` the homeserver presents to the AS receiver (required).
    pub hs_token: String,
    /// The `as_token` the bridge presents to the homeserver (required).
    pub as_token: String,
    /// The AS receiver bind address (loopback only).
    pub bind_addr: String,
    /// The bridge state dir (SQLite, custody.jsonl, qr-login.png, media-cache/).
    pub state_dir: PathBuf,
    /// EXPERIMENTAL gate: allow a live personal-WeChat backend (default off).
    pub allow_personal_wechat: bool,
    /// `require_mention` → [`GroupMode`] (GA-2).
    pub require_mention: bool,
    /// The derived group-admission mode.
    pub group_mode: GroupMode,
    /// The operator's DM/group allow-lists.
    pub policy: PolicyConfig,
}

impl Default for BridgeConfig {
    fn default() -> Self {
        Self {
            platform: Platform::WechatPersonal,
            homeserver: DEFAULT_HOMESERVER.to_string(),
            as_id: DEFAULT_AS_ID.to_string(),
            hs_token: String::new(),
            as_token: String::new(),
            bind_addr: DEFAULT_BIND_ADDR.to_string(),
            state_dir: PathBuf::from("./state/wechat"),
            allow_personal_wechat: false,
            require_mention: false,
            group_mode: GroupMode::All,
            policy: PolicyConfig::default(),
        }
    }
}

fn parse_bool(key: &'static str, raw: &str) -> Result<bool, ConfigError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(true),
        "0" | "false" | "no" | "off" | "" => Ok(false),
        _ => Err(ConfigError::Invalid {
            key,
            value: raw.to_string(),
            reason: "expected a boolean (true/false/1/0/yes/no/on/off)",
        }),
    }
}

fn parse_list(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

impl BridgeConfig {
    /// Load the configuration from the process environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_map(std::env::vars())
    }

    /// Load the configuration from an arbitrary key/value source (testable).
    ///
    /// Recognised variables (all optional except the two tokens):
    /// `WECHAT_HOMESERVER`, `WECHAT_AS_ID`, `WECHAT_HS_TOKEN`*, `WECHAT_AS_TOKEN`*,
    /// `WECHAT_BIND_ADDR`, `WECHAT_STATE_DIR`, `ALLOW_PERSONAL_WECHAT`,
    /// `WECHAT_REQUIRE_MENTION`, `WECHAT_DM_POLICY`, `WECHAT_GROUP_POLICY`,
    /// `WECHAT_ALLOW_FROM`, `WECHAT_GROUP_ALLOW_FROM`. (* = required, non-empty.)
    pub fn from_map<I, K, V>(vars: I) -> Result<Self, ConfigError>
    where
        I: IntoIterator<Item = (K, V)>,
        K: Into<String>,
        V: Into<String>,
    {
        let map: HashMap<String, String> = vars
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        let get = |k: &str| map.get(k).cloned().unwrap_or_default();

        let hs_token = get("WECHAT_HS_TOKEN");
        if hs_token.trim().is_empty() {
            return Err(ConfigError::Missing("WECHAT_HS_TOKEN"));
        }
        let as_token = get("WECHAT_AS_TOKEN");
        if as_token.trim().is_empty() {
            return Err(ConfigError::Missing("WECHAT_AS_TOKEN"));
        }

        let homeserver = non_empty(get("WECHAT_HOMESERVER"), DEFAULT_HOMESERVER);
        let as_id = non_empty(get("WECHAT_AS_ID"), DEFAULT_AS_ID);
        let bind_addr = non_empty(get("WECHAT_BIND_ADDR"), DEFAULT_BIND_ADDR);
        let state_dir = PathBuf::from(non_empty(get("WECHAT_STATE_DIR"), "./state/wechat"));

        let allow_personal_wechat =
            parse_bool("ALLOW_PERSONAL_WECHAT", &get("ALLOW_PERSONAL_WECHAT"))?;
        let require_mention = parse_bool("WECHAT_REQUIRE_MENTION", &get("WECHAT_REQUIRE_MENTION"))?;

        let policy = PolicyConfig {
            dm_policy: parse_policy_mode(&get("WECHAT_DM_POLICY"))?,
            group_policy: parse_policy_mode(&get("WECHAT_GROUP_POLICY"))?,
            allow_from: parse_list(&get("WECHAT_ALLOW_FROM")),
            group_allow_from: parse_list(&get("WECHAT_GROUP_ALLOW_FROM")),
        };

        Ok(Self {
            platform: Platform::WechatPersonal,
            homeserver,
            as_id,
            hs_token,
            as_token,
            bind_addr,
            state_dir,
            allow_personal_wechat,
            require_mention,
            group_mode: if require_mention {
                GroupMode::MentionOnly
            } else {
                GroupMode::All
            },
            policy,
        })
    }

    /// Fail-closed gate: refuse a LIVE personal-WeChat backend unless the
    /// EXPERIMENTAL `allow_personal_wechat` switch is explicitly on. The offline /
    /// synthetic path is always allowed.
    pub fn assert_live_allowed(&self) -> Result<(), ConfigError> {
        if self.allow_personal_wechat {
            Ok(())
        } else {
            Err(ConfigError::Gated)
        }
    }
}

fn non_empty(value: String, fallback: &str) -> String {
    if value.trim().is_empty() {
        fallback.to_string()
    } else {
        value
    }
}

fn parse_policy_mode(raw: &str) -> Result<crate::adapter::policy::PolicyMode, ConfigError> {
    use crate::adapter::policy::PolicyMode;
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "all" => Ok(PolicyMode::All),
        "allowlist" => Ok(PolicyMode::Allowlist),
        "disabled" => Ok(PolicyMode::Disabled),
        _ => Err(ConfigError::Invalid {
            key: "WECHAT_*_POLICY",
            value: raw.to_string(),
            reason: "expected all|allowlist|disabled",
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::policy::PolicyMode;

    fn vars(v: Vec<(&str, &str)>) -> Vec<(String, String)> {
        v.into_iter()
            .map(|(k, val)| (k.to_string(), val.to_string()))
            .collect()
    }

    #[test]
    fn missing_tokens_fail_closed() {
        assert_eq!(
            BridgeConfig::from_map(vars(vec![])).unwrap_err(),
            ConfigError::Missing("WECHAT_HS_TOKEN")
        );
        assert_eq!(
            BridgeConfig::from_map(vars(vec![("WECHAT_HS_TOKEN", "hs")])).unwrap_err(),
            ConfigError::Missing("WECHAT_AS_TOKEN")
        );
        // Whitespace-only is treated as missing.
        assert_eq!(
            BridgeConfig::from_map(vars(vec![
                ("WECHAT_HS_TOKEN", "  "),
                ("WECHAT_AS_TOKEN", "as")
            ]))
            .unwrap_err(),
            ConfigError::Missing("WECHAT_HS_TOKEN")
        );
    }

    #[test]
    fn defaults_and_group_mode() {
        let cfg = BridgeConfig::from_map(vars(vec![
            ("WECHAT_HS_TOKEN", "hs"),
            ("WECHAT_AS_TOKEN", "as"),
        ]))
        .unwrap();
        assert_eq!(cfg.homeserver, DEFAULT_HOMESERVER);
        assert_eq!(cfg.as_id, DEFAULT_AS_ID);
        assert_eq!(cfg.bind_addr, DEFAULT_BIND_ADDR);
        assert!(!cfg.allow_personal_wechat);
        assert_eq!(cfg.group_mode, GroupMode::All);

        let mention = BridgeConfig::from_map(vars(vec![
            ("WECHAT_HS_TOKEN", "hs"),
            ("WECHAT_AS_TOKEN", "as"),
            ("WECHAT_REQUIRE_MENTION", "true"),
        ]))
        .unwrap();
        assert_eq!(mention.group_mode, GroupMode::MentionOnly);
    }

    #[test]
    fn policy_lists_parse() {
        let cfg = BridgeConfig::from_map(vars(vec![
            ("WECHAT_HS_TOKEN", "hs"),
            ("WECHAT_AS_TOKEN", "as"),
            ("WECHAT_DM_POLICY", "allowlist"),
            ("WECHAT_GROUP_POLICY", "disabled"),
            ("WECHAT_ALLOW_FROM", "wxid_a, wxid_b ,"),
        ]))
        .unwrap();
        assert_eq!(cfg.policy.dm_policy, PolicyMode::Allowlist);
        assert_eq!(cfg.policy.group_policy, PolicyMode::Disabled);
        assert_eq!(cfg.policy.allow_from, vec!["wxid_a", "wxid_b"]);
    }

    #[test]
    fn invalid_values_fail_closed() {
        assert!(matches!(
            BridgeConfig::from_map(vars(vec![
                ("WECHAT_HS_TOKEN", "hs"),
                ("WECHAT_AS_TOKEN", "as"),
                ("ALLOW_PERSONAL_WECHAT", "maybe")
            ]))
            .unwrap_err(),
            ConfigError::Invalid { .. }
        ));
        assert!(matches!(
            BridgeConfig::from_map(vars(vec![
                ("WECHAT_HS_TOKEN", "hs"),
                ("WECHAT_AS_TOKEN", "as"),
                ("WECHAT_DM_POLICY", "sometimes")
            ]))
            .unwrap_err(),
            ConfigError::Invalid { .. }
        ));
    }

    #[test]
    fn live_backend_is_gated_off_by_default() {
        let cfg = BridgeConfig::from_map(vars(vec![
            ("WECHAT_HS_TOKEN", "hs"),
            ("WECHAT_AS_TOKEN", "as"),
        ]))
        .unwrap();
        assert_eq!(cfg.assert_live_allowed().unwrap_err(), ConfigError::Gated);

        let allowed = BridgeConfig::from_map(vars(vec![
            ("WECHAT_HS_TOKEN", "hs"),
            ("WECHAT_AS_TOKEN", "as"),
            ("ALLOW_PERSONAL_WECHAT", "on"),
        ]))
        .unwrap();
        assert!(allowed.assert_live_allowed().is_ok());
    }
}
