//! Inbound normalization (DESIGN.md D.2.1 seam, G.1 step 2, AMSS SANITIZE-*/ID-3/TS-2).
//!
//! Maps a RAW [`BackendMessage`] into a validated [`InboundMessage`] — the single
//! boundary where remote-supplied strings are sanitized so every downstream
//! consumer (portal name, ghost display name, `[name]:` prefix) sees clean data.
//! Pure and hermetic: no backend, no network.

use crate::core::ids::derive_is_group;
use crate::core::sanitize::{sanitize_remote_string, SanitizeOptions};
use crate::core::timestamps::resolve_inbound_timestamp;
use crate::core::types::{InboundMessage, MediaAttachment, Platform};

use super::backend::BackendMessage;

/// SANITIZE-4 length cap for normalized conversation/sender names.
pub const NORMALIZE_NAME_MAX: usize = 100;

/// Sanitize a remote name with an empty-after-sanitize fallback (SANITIZE-7).
fn clean_name(raw: Option<&str>, fallback: &str) -> String {
    sanitize_remote_string(
        raw.unwrap_or(""),
        &SanitizeOptions {
            max_length: NORMALIZE_NAME_MAX,
            guard_prefix: false,
            html_escape: false,
            empty_fallback: fallback.to_string(),
        },
    )
}

/// Normalize a raw backend message into an [`InboundMessage`].
///
/// - `is_group` is DERIVED from the conversation id/type (ID-3), never trusted
///   from a single remote boolean.
/// - `conversation_name`/`sender_name` are sanitized at ingress with a safe
///   fallback (SANITIZE-1..7): empty → the conversation id / sender id.
/// - `timestamp` prefers a finite remote `created_at`, else `local_receive_ms` (TS-2).
/// - `text` is passed through verbatim (it is message content, not a rendered
///   name); only name-bearing fields are sanitized (G.3).
pub fn normalize_inbound(
    raw: &BackendMessage,
    platform: Platform,
    local_receive_ms: i64,
) -> InboundMessage {
    let is_group = derive_is_group(
        platform,
        &raw.conversation_id,
        raw.conversation_type.as_deref(),
    );
    let conversation_name = clean_name(raw.conversation_name.as_deref(), &raw.conversation_id);
    let sender_name = clean_name(raw.sender_name.as_deref(), &raw.sender_id);
    let timestamp = resolve_inbound_timestamp(raw.created_at, local_receive_ms);
    let media = if raw.media.is_empty() {
        None
    } else {
        Some(
            raw.media
                .iter()
                .map(|m| MediaAttachment {
                    mime_type: m.mime_type.clone(),
                    filename: m.filename.clone(),
                    data: m.data.clone(),
                })
                .collect(),
        )
    };
    InboundMessage {
        platform,
        remote_conversation_id: raw.conversation_id.clone(),
        conversation_name,
        is_group,
        remote_sender_id: raw.sender_id.clone(),
        sender_name,
        remote_message_id: raw.message_id.clone(),
        timestamp,
        text: raw.text.clone(),
        media,
        reply_to_remote_message_id: raw.reply_to_message_id.clone(),
        sender_avatar_url: raw.sender_avatar_url.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::backend::BackendMedia;

    fn base() -> BackendMessage {
        BackendMessage {
            conversation_id: "wxid_abc".to_string(),
            conversation_name: Some("Bob".to_string()),
            conversation_type: None,
            sender_id: "wxid_abc".to_string(),
            sender_name: Some("Bob Lee".to_string()),
            sender_avatar_url: Some("http://x/a.png".to_string()),
            message_id: "m1".to_string(),
            created_at: Some(1_700_000_000_000.0),
            text: Some("hello".to_string()),
            reply_to_message_id: None,
            mentions_self: false,
            quote_to_self: false,
            media: vec![],
        }
    }

    #[test]
    fn dm_normalizes_and_derives_not_group() {
        let m = normalize_inbound(&base(), Platform::WechatPersonal, 5);
        assert!(!m.is_group);
        assert_eq!(m.conversation_name, "Bob");
        assert_eq!(m.sender_name, "Bob Lee");
        assert_eq!(m.timestamp, 1_700_000_000_000);
        assert_eq!(m.text.as_deref(), Some("hello"));
        assert!(m.media.is_none());
    }

    #[test]
    fn chatroom_id_derives_group() {
        let mut raw = base();
        raw.conversation_id = "12345@chatroom".to_string();
        let m = normalize_inbound(&raw, Platform::WechatPersonal, 5);
        assert!(m.is_group);
    }

    #[test]
    fn missing_created_at_falls_back_to_local_receive() {
        let mut raw = base();
        raw.created_at = None;
        assert_eq!(
            normalize_inbound(&raw, Platform::WechatPersonal, 42).timestamp,
            42
        );
        raw.created_at = Some(f64::NAN);
        assert_eq!(
            normalize_inbound(&raw, Platform::WechatPersonal, 43).timestamp,
            43
        );
    }

    #[test]
    fn names_are_sanitized_with_fallbacks() {
        let mut raw = base();
        // Control/bidi stripped from the sender name.
        raw.sender_name = Some("Bo\u{1}b\u{202e}Lee".to_string());
        // Empty-after-sanitize conversation name falls back to the conversation id.
        raw.conversation_name = Some("\u{1}\u{2}".to_string());
        let m = normalize_inbound(&raw, Platform::WechatPersonal, 5);
        assert_eq!(m.sender_name, "BobLee");
        assert_eq!(m.conversation_name, "wxid_abc");
    }

    #[test]
    fn media_and_reply_are_mapped() {
        let mut raw = base();
        raw.reply_to_message_id = Some("m0".to_string());
        raw.media = vec![BackendMedia {
            mime_type: "image/png".to_string(),
            filename: "a.png".to_string(),
            data: vec![1, 2, 3],
        }];
        let m = normalize_inbound(&raw, Platform::WechatPersonal, 5);
        assert_eq!(m.reply_to_remote_message_id.as_deref(), Some("m0"));
        let media = m.media.unwrap();
        assert_eq!(media.len(), 1);
        assert_eq!(media[0].mime_type, "image/png");
        assert_eq!(media[0].data, vec![1, 2, 3]);
    }
}
