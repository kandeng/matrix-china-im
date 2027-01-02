//! Appservice registration helper (`--generate-registration`, design.md Part E).
//! A native Rust projection of `packages/core/src/registration.ts`.
//!
//! Pure logic: derives the exclusive/disjoint ghost namespace regex from the SAME
//! prefix table used by [`super::ids`] (ID-1 — a ghost MXID MUST live in the
//! bridge's reserved namespace), mints tokens, and serializes `registration.yaml`.

use serde::{Deserialize, Serialize};

use super::ids::platform_prefix;
use super::types::Platform;

/// Human/AS label per platform (`sender_localpart = matrix-china-<label>`).
pub fn platform_label(platform: Platform) -> &'static str {
    match platform {
        Platform::WechatPersonal => "wechat",
        Platform::Wecom => "wecom",
        Platform::Dingtalk => "dingtalk",
    }
}

/// AS bot localpart: `matrix-china-{wechat,wecom,dingtalk}` (Part E).
pub fn sender_localpart(platform: Platform) -> String {
    format!("matrix-china-{}", platform_label(platform))
}

/// AS bot MXID: `@matrix-china-<label>:<homeserver>` (E.2 room creator, PL 100).
pub fn as_bot_mxid(platform: Platform, homeserver: &str) -> String {
    format!("@{}:{}", sender_localpart(platform), homeserver)
}

/// ID-1: the reserved, exclusive ghost namespace regex. Derived from the actual
/// ghost localpart prefix so every `ghost_mxid()` provably lands inside it. The
/// literal `_` delimiter keeps the three namespaces pairwise disjoint.
pub fn ghost_namespace_regex(platform: Platform) -> String {
    format!("@{}_.*", platform_prefix(platform))
}

/// M6/I.11: the control room is a dedicated, invite-only room owned by the AS bot.
/// Its alias localpart is deterministic per platform so the bridge can (re)create
/// and find the same room across restarts.
pub fn control_room_alias_localpart(platform: Platform) -> String {
    format!("matrix-china-{}-control", platform_label(platform))
}

/// The canonical control-room alias: `#matrix-china-<label>-control:<homeserver>`.
pub fn control_room_alias(platform: Platform, homeserver: &str) -> String {
    format!("#{}:{homeserver}", control_room_alias_localpart(platform))
}

/// M6/I.11: the reserved, exclusive control-room ALIAS namespace regex. Reserving
/// it is what makes Synapse push events in the AS-bot-owned control room to the
/// bridge — a `users`-only namespace would NOT deliver an operator's `!status`.
/// The `-control` suffix keeps the three alias namespaces pairwise disjoint.
pub fn control_room_alias_namespace_regex(platform: Platform) -> String {
    format!("#{}.*", control_room_alias_localpart(platform))
}

/// An exclusive/disjoint namespace declaration (`registration.yaml`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegistrationNamespace {
    pub exclusive: bool,
    pub regex: String,
}

/// The `namespaces` block. Portals carry no canonical alias (E.2) → empty
/// `aliases`/`rooms`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegistrationNamespaces {
    pub users: Vec<RegistrationNamespace>,
    pub aliases: Vec<RegistrationNamespace>,
    pub rooms: Vec<RegistrationNamespace>,
}

/// A complete appservice registration (the `registration.yaml` shape Synapse reads).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppserviceRegistration {
    pub id: String,
    pub as_token: String,
    pub hs_token: String,
    pub url: String,
    pub sender_localpart: String,
    pub rate_limited: bool,
    pub namespaces: RegistrationNamespaces,
}

/// Options for [`generate_registration`]. Tokens are injected in tests; when
/// omitted a random 32-byte hex token is minted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GenerateRegistrationOptions {
    pub platform: Platform,
    /// Transaction endpoint Synapse pushes `PUT /transactions/{txnId}` to.
    pub url: String,
    /// Override the auto-generated registration id.
    pub id: Option<String>,
    pub as_token: Option<String>,
    pub hs_token: Option<String>,
    /// Default false (appservices are not rate-limited).
    pub rate_limited: Option<bool>,
}

/// Mint a 32-byte cryptographically-random lowercase-hex token (64 chars).
pub fn mint_token() -> String {
    let mut buf = [0u8; 32];
    // getrandom::fill panics only if the OS RNG is unavailable, which is fatal
    // for an appservice that cannot mint registration secrets anyway.
    getrandom::fill(&mut buf).expect("OS random generator unavailable");
    let mut out = String::with_capacity(buf.len() * 2);
    for byte in buf {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Build the registration object for one bridge/appservice.
pub fn generate_registration(opts: &GenerateRegistrationOptions) -> AppserviceRegistration {
    AppserviceRegistration {
        id: opts
            .id
            .clone()
            .unwrap_or_else(|| format!("matrix-china-{}", platform_label(opts.platform))),
        as_token: opts.as_token.clone().unwrap_or_else(mint_token),
        hs_token: opts.hs_token.clone().unwrap_or_else(mint_token),
        url: opts.url.clone(),
        sender_localpart: sender_localpart(opts.platform),
        rate_limited: opts.rate_limited.unwrap_or(false),
        namespaces: RegistrationNamespaces {
            // Portals carry no canonical alias (E.2). The control room DOES
            // (M6/I.11): reserving its alias namespace is what makes Synapse
            // deliver operator `!`-commands to the bridge. Rooms namespace stays
            // empty (room ids are discovered via the alias, not reserved).
            users: vec![RegistrationNamespace {
                exclusive: true,
                regex: ghost_namespace_regex(opts.platform),
            }],
            aliases: vec![RegistrationNamespace {
                exclusive: true,
                regex: control_room_alias_namespace_regex(opts.platform),
            }],
            rooms: vec![],
        },
    }
}

/// Quote a YAML scalar (escape `\` then `"`), matching `yamlString` in the TS.
fn yaml_string(s: &str) -> String {
    let escaped = s.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

/// Append a `namespaces.<key>` block: `[]` when empty, else the item list.
fn push_namespace_block(lines: &mut Vec<String>, key: &str, list: &[RegistrationNamespace]) {
    if list.is_empty() {
        lines.push(format!("  {key}: []"));
        return;
    }
    lines.push(format!("  {key}:"));
    for ns in list {
        lines.push(format!("    - exclusive: {}", ns.exclusive));
        lines.push(format!("      regex: {}", yaml_string(&ns.regex)));
    }
}

/// Serialize to `registration.yaml` (minimal, dependency-free YAML).
pub fn serialize_registration(reg: &AppserviceRegistration) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("id: {}", reg.id));
    lines.push(format!("as_token: {}", yaml_string(&reg.as_token)));
    lines.push(format!("hs_token: {}", yaml_string(&reg.hs_token)));
    lines.push(format!("url: {}", reg.url));
    lines.push(format!("sender_localpart: {}", reg.sender_localpart));
    lines.push(format!("rate_limited: {}", reg.rate_limited));
    lines.push("namespaces:".to_string());
    push_namespace_block(&mut lines, "users", &reg.namespaces.users);
    push_namespace_block(&mut lines, "aliases", &reg.namespaces.aliases);
    push_namespace_block(&mut lines, "rooms", &reg.namespaces.rooms);
    lines.join("\n") + "\n"
}

/// M.3 #1/#7: the three ghost namespaces MUST be pairwise disjoint and each
/// anchored/exclusive. Returns `true` when no platform's regex matches another
/// platform's representative ghost id.
///
/// Each regex is `@<prefix>_.*` with an alphanumeric `prefix` and literal `@`/`_`,
/// so an unanchored regex search (JS `RegExp.test`) is exactly a "contains
/// `@<prefix>_`" substring test — no regex engine required for parity.
pub fn namespaces_are_disjoint(platforms: &[Platform]) -> bool {
    for a in platforms {
        for b in platforms {
            if a == b {
                continue;
            }
            let needle = format!("@{}_", platform_prefix(*b));
            let sample = format!("@{}_sampleid:example.com", platform_prefix(*a));
            if sample.contains(&needle) {
                return false;
            }
        }
    }
    true
}

/// M6/I.11: the three control-room ALIAS namespaces MUST also be pairwise disjoint
/// and exclusive, so Synapse reserves each bridge's control alias without overlap.
/// Returns `true` when no platform's alias regex matches another's control alias.
///
/// Each regex is `#matrix-china-<label>-control.*`, so an unanchored regex search
/// (JS `RegExp.test`) is exactly a "contains `#matrix-china-<label>-control`"
/// substring test — no regex engine required for parity.
pub fn alias_namespaces_are_disjoint(platforms: &[Platform]) -> bool {
    for a in platforms {
        for b in platforms {
            if a == b {
                continue;
            }
            let needle = format!("#{}", control_room_alias_localpart(*b));
            let sample = control_room_alias(*a, "example.com");
            if sample.contains(&needle) {
                return false;
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all() -> Vec<Platform> {
        vec![
            Platform::WechatPersonal,
            Platform::Wecom,
            Platform::Dingtalk,
        ]
    }

    #[test]
    fn fixed_sender_localpart_and_id_per_platform() {
        let reg = generate_registration(&GenerateRegistrationOptions {
            platform: Platform::WechatPersonal,
            url: "http://127.0.0.1:9001".to_string(),
            id: None,
            as_token: Some("as".to_string()),
            hs_token: Some("hs".to_string()),
            rate_limited: None,
        });
        assert_eq!(reg.id, "matrix-china-wechat");
        assert_eq!(reg.sender_localpart, "matrix-china-wechat");
        assert_eq!(reg.url, "http://127.0.0.1:9001");
        assert!(!reg.rate_limited);
        assert_eq!(
            sender_localpart(Platform::Dingtalk),
            "matrix-china-dingtalk"
        );
        assert_eq!(
            as_bot_mxid(Platform::Wecom, "example.com"),
            "@matrix-china-wecom:example.com"
        );
    }

    #[test]
    fn injected_tokens_used_and_random_tokens_are_64_hex() {
        let injected = generate_registration(&GenerateRegistrationOptions {
            platform: Platform::Wecom,
            url: "http://x".to_string(),
            id: None,
            as_token: Some("A".to_string()),
            hs_token: Some("B".to_string()),
            rate_limited: None,
        });
        assert_eq!(injected.as_token, "A");
        assert_eq!(injected.hs_token, "B");

        let random = generate_registration(&GenerateRegistrationOptions {
            platform: Platform::Wecom,
            url: "http://x".to_string(),
            id: None,
            as_token: None,
            hs_token: None,
            rate_limited: None,
        });
        assert!(is_64_hex(&random.as_token));
        assert!(is_64_hex(&random.hs_token));
        assert_ne!(random.as_token, random.hs_token);
    }

    fn is_64_hex(s: &str) -> bool {
        s.len() == 64
            && s.chars()
                .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
    }

    #[test]
    fn exclusive_users_and_control_room_alias_namespaces() {
        let reg = generate_registration(&GenerateRegistrationOptions {
            platform: Platform::Dingtalk,
            url: "http://x".to_string(),
            id: None,
            as_token: None,
            hs_token: None,
            rate_limited: None,
        });
        assert_eq!(reg.namespaces.users.len(), 1);
        assert!(reg.namespaces.users[0].exclusive);
        assert_eq!(reg.namespaces.aliases.len(), 1);
        assert!(reg.namespaces.aliases[0].exclusive);
        assert_eq!(
            reg.namespaces.aliases[0].regex,
            control_room_alias_namespace_regex(Platform::Dingtalk)
        );
        assert!(reg.namespaces.rooms.is_empty());
    }

    #[test]
    fn control_room_alias_is_deterministic_per_platform() {
        assert_eq!(
            control_room_alias_localpart(Platform::Wecom),
            "matrix-china-wecom-control"
        );
        assert_eq!(
            control_room_alias(Platform::WechatPersonal, "example.com"),
            "#matrix-china-wechat-control:example.com"
        );
        assert_eq!(
            control_room_alias_namespace_regex(Platform::Dingtalk),
            "#matrix-china-dingtalk-control.*"
        );
    }

    #[test]
    fn alias_namespaces_are_pairwise_disjoint() {
        assert!(alias_namespaces_are_disjoint(&all()));
    }

    #[test]
    fn every_ghost_mxid_lands_inside_its_namespace() {
        for p in all() {
            let regex = ghost_namespace_regex(p);
            let needle = format!("@{}_", platform_prefix(p));
            let mxid = super::super::ids::ghost_mxid(p, "some Remote/User.1", "example.com");
            // Unanchored `@<prefix>_.*` ≡ contains `@<prefix>_`.
            assert!(mxid.contains(&needle), "{mxid} outside {regex}");
        }
    }

    #[test]
    fn namespaces_are_pairwise_disjoint() {
        assert!(namespaces_are_disjoint(&all()));
    }

    #[test]
    fn serialize_registration_is_stable_quoted_yaml() {
        let yaml = serialize_registration(&generate_registration(&GenerateRegistrationOptions {
            platform: Platform::WechatPersonal,
            url: "http://127.0.0.1:9001".to_string(),
            id: None,
            as_token: Some("as".to_string()),
            hs_token: Some("hs".to_string()),
            rate_limited: None,
        }));
        assert!(yaml.contains("id: matrix-china-wechat"));
        assert!(yaml.contains("as_token: \"as\""));
        assert!(yaml.contains("sender_localpart: matrix-china-wechat"));
        assert!(yaml.contains("rate_limited: false"));
        assert!(yaml.contains("    - exclusive: true"));
        assert!(yaml.contains(&format!(
            "      regex: \"{}\"",
            ghost_namespace_regex(Platform::WechatPersonal)
        )));
        assert!(yaml.contains("  aliases:"));
        assert!(yaml.contains(&format!(
            "      regex: \"{}\"",
            control_room_alias_namespace_regex(Platform::WechatPersonal)
        )));
        assert!(yaml.contains("  rooms: []"));
        assert!(yaml.ends_with('\n'));
    }
}
