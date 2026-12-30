//! F.3 media-failure & partial-send policy (DESIGN.md F.3, acceptance #11). Pure
//! resolution: a media failure NEVER silently drops the whole message — the text
//! part survives and each failed attachment becomes an `m.notice` placeholder
//! carrying `im.matrix_china.media_error{code}` (NOTICE-1). Thumbnail failure is
//! skip-only (MEDIA-7). Mirrors `packages/core/src/media-failure.ts`.

use serde::{Deserialize, Serialize};

use super::media::{
    build_media_failure_notice, MediaFailureCode, MediaFailureNotice, MediaFailureNoticeOptions,
};

/// Direction of the media flow (informational; resolution is direction-agnostic).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaDirection {
    Inbound,
    Outbound,
}

/// A single attachment's success/failure injection.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentInjection {
    pub filename: String,
    /// Absent/null = the attachment succeeds (its media event is emitted elsewhere).
    #[serde(default)]
    pub failure: Option<MediaFailureCode>,
    /// MEDIA-7 skip-only degradation — never a placeholder, never a drop.
    #[serde(default)]
    pub thumbnail_failed: Option<bool>,
    #[serde(default)]
    pub remote_message_id: Option<String>,
    #[serde(default)]
    pub size_bytes: Option<i64>,
    #[serde(default)]
    pub limit_bytes: Option<i64>,
}

/// F.3 media-failure configuration.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaFailureConfig {
    /// F.3 `media_all_or_nothing` (default off = per-attachment independence).
    #[serde(default)]
    pub media_all_or_nothing: Option<bool>,
    /// F.3 `media_passthrough_on_transcode_failure` (default off).
    #[serde(default)]
    pub passthrough_on_transcode_failure: Option<bool>,
}

/// Input to [`resolve_media_failure`].
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaFailureInput {
    pub direction: MediaDirection,
    /// Text/context part — always survives (may be absent).
    #[serde(default)]
    pub text: Option<String>,
    pub attachments: Vec<AttachmentInjection>,
    #[serde(default)]
    pub config: Option<MediaFailureConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TextContent {
    pub msgtype: &'static str,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PassthroughContent {
    pub msgtype: &'static str,
    pub body: String,
}

/// A resolved event to emit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ResolvedEvent {
    Text { content: TextContent },
    Notice { content: MediaFailureNotice },
    Passthrough { content: PassthroughContent },
}

/// The resolved set of events plus F.3 / MEDIA-7 metrics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaFailureResult {
    pub events: Vec<ResolvedEvent>,
    /// F.3 media-failure metric (M6).
    pub media_failures: i64,
    /// MEDIA-7 thumbnail_failures metric (a subset of M6, NOT a media failure).
    pub thumbnail_failures: i64,
}

/// Resolve a message's media failures into the events to emit (F.3).
pub fn resolve_media_failure(input: &MediaFailureInput) -> MediaFailureResult {
    let cfg = input.config.unwrap_or_default();
    let all_or_nothing = cfg.media_all_or_nothing == Some(true);
    let passthrough = cfg.passthrough_on_transcode_failure == Some(true);
    let mut events: Vec<ResolvedEvent> = Vec::new();
    let mut media_failures = 0i64;
    let mut thumbnail_failures = 0i64;

    // F.3 governing rule: text/context always survives.
    if let Some(text) = &input.text {
        if !text.is_empty() {
            events.push(ResolvedEvent::Text {
                content: TextContent {
                    msgtype: "m.text",
                    body: text.clone(),
                },
            });
        }
    }

    let mut short_circuit = false;
    for att in &input.attachments {
        // MEDIA-7: thumbnail failure is skip-only — count it, never a placeholder.
        if att.thumbnail_failed == Some(true) {
            thumbnail_failures += 1;
        }

        let code = match att.failure {
            None => continue, // success: media event emitted by the caller
            Some(c) => c,
        };

        if all_or_nothing && short_circuit {
            continue; // one placeholder for the whole message
        }

        // F.3 passthrough: a transcode failure may attach the raw bytes as m.file.
        if passthrough && code == MediaFailureCode::TranscodeFailed {
            events.push(ResolvedEvent::Passthrough {
                content: PassthroughContent {
                    msgtype: "m.file",
                    body: att.filename.clone(),
                },
            });
            if all_or_nothing {
                short_circuit = true;
            }
            continue;
        }

        media_failures += 1;
        events.push(ResolvedEvent::Notice {
            content: build_media_failure_notice(
                code,
                &MediaFailureNoticeOptions {
                    filename: Some(att.filename.clone()),
                    remote_message_id: att.remote_message_id.clone(),
                    size_bytes: att.size_bytes,
                    limit_bytes: att.limit_bytes,
                },
            ),
        });
        if all_or_nothing {
            short_circuit = true;
        }
    }

    MediaFailureResult {
        events,
        media_failures,
        thumbnail_failures,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_survives_and_oversize_becomes_notice() {
        let input: MediaFailureInput = serde_json::from_value(serde_json::json!({
            "direction": "inbound",
            "text": "see file",
            "attachments": [
                { "filename": "big.mp4", "failure": "oversize", "sizeBytes": 99, "limitBytes": 10 }
            ]
        }))
        .unwrap();
        let r = resolve_media_failure(&input);
        assert_eq!(r.media_failures, 1);
        assert_eq!(r.thumbnail_failures, 0);
        assert_eq!(r.events.len(), 2);
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(
            v["events"][1]["content"]["im.matrix_china.media_error"]["code"],
            "oversize"
        );
    }
}
