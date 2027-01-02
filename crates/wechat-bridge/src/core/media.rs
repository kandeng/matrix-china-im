//! Media / MXC helpers (AMSS MEDIA-*, design.md F.1). Pure logic only: magic-byte
//! mime sniffing, size/mime gating, msgtype mapping, MXC parsing, transcode
//! decisions, caption-coalescing windows, and clean-rejection notices.
//! Mirrors `packages/core/src/media.ts`.

use serde::{Deserialize, Serialize};

/// Canonical F.3 media-failure codes (design.md F.3 / acceptance #11).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaFailureCode {
    Expired,
    DownloadFailed,
    Corrupt,
    UnsupportedCodec,
    Oversize,
    TranscodeFailed,
    UploadFailed,
}

impl MediaFailureCode {
    /// The human-readable rejection phrase (matches the TS `HUMAN` map).
    pub fn human(self) -> &'static str {
        match self {
            MediaFailureCode::Expired => "media link expired before it could be fetched",
            MediaFailureCode::DownloadFailed => "could not be downloaded",
            MediaFailureCode::Corrupt => "was corrupt and could not be decoded",
            MediaFailureCode::UnsupportedCodec => "unsupported media type",
            MediaFailureCode::Oversize => "too large to bridge",
            MediaFailureCode::TranscodeFailed => "could not be converted",
            MediaFailureCode::UploadFailed => "could not be uploaded",
        }
    }
}

/// Media policy configuration (MEDIA-1/2/6, CAP-2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaConfig {
    /// MEDIA-1 / CAP-2 hard size cap, in bytes.
    pub max_bytes: i64,
    /// MEDIA-2 allow-list of effective (sniffed) mimetypes.
    pub allowed_mimes: Vec<String>,
    /// MEDIA-6: caption arriving this long after media coalesces into it.
    pub media_caption_window_ms: i64,
    /// MEDIA-6: media arriving this long after text coalesces into it.
    pub text_media_window_ms: i64,
}

/// The default media configuration (matches `DEFAULT_MEDIA_CONFIG`).
pub fn default_media_config() -> MediaConfig {
    MediaConfig {
        max_bytes: 25 * 1024 * 1024,
        allowed_mimes: [
            "image/jpeg",
            "image/png",
            "image/gif",
            "image/webp",
            "video/mp4",
            "video/quicktime",
            "video/webm",
            "audio/ogg",
            "audio/mpeg",
            "audio/wav",
            "audio/x-silk",
            "application/pdf",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect(),
        media_caption_window_ms: 5000,
        text_media_window_ms: 1500,
    }
}

fn starts_with(b: &[u8], seq: &[u8], off: usize) -> bool {
    if b.len() < off + seq.len() {
        return false;
    }
    b[off..off + seq.len()] == *seq
}

/// MEDIA-2: determine the effective mimetype by magic-byte sniffing, never by the
/// remote-supplied extension/claim. Returns `None` when unrecognised.
pub fn sniff_mime_type(bytes: &[u8]) -> Option<&'static str> {
    if starts_with(bytes, &[0xff, 0xd8, 0xff], 0) {
        return Some("image/jpeg");
    }
    if starts_with(bytes, &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0) {
        return Some("image/png");
    }
    if starts_with(bytes, b"GIF87a", 0) || starts_with(bytes, b"GIF89a", 0) {
        return Some("image/gif");
    }
    if starts_with(bytes, b"RIFF", 0) && starts_with(bytes, b"WEBP", 8) {
        return Some("image/webp");
    }
    if starts_with(bytes, b"RIFF", 0) && starts_with(bytes, b"WAVE", 8) {
        return Some("audio/wav");
    }
    if starts_with(bytes, b"OggS", 0) {
        return Some("audio/ogg");
    }
    if starts_with(bytes, b"ID3", 0) {
        return Some("audio/mpeg");
    }
    if starts_with(bytes, b"#!SILK", 0) || starts_with(bytes, &[0xff, 0xf6], 0) {
        return Some("audio/x-silk");
    }
    if starts_with(bytes, b"%PDF", 0) {
        return Some("application/pdf");
    }
    if starts_with(bytes, &[0x1a, 0x45, 0xdf, 0xa3], 0) {
        return Some("video/webm");
    }
    if starts_with(bytes, b"ftyp", 4) {
        let brand = if bytes.len() >= 12 {
            [bytes[8], bytes[9], bytes[10], bytes[11]]
        } else {
            [0, 0, 0, 0]
        };
        return if &brand == b"qt  " {
            Some("video/quicktime")
        } else {
            Some("video/mp4")
        };
    }
    if bytes.len() >= 2 && bytes[0] == 0xff && (bytes[1] & 0xe0) == 0xe0 {
        return Some("audio/mpeg");
    }
    None
}

/// MEDIA-4: map an effective mimetype to its Matrix msgtype.
pub fn msg_type_for_mime(mime: &str) -> &'static str {
    if mime.starts_with("image/") {
        "m.image"
    } else if mime.starts_with("video/") {
        "m.video"
    } else if mime.starts_with("audio/") {
        "m.audio"
    } else {
        "m.file"
    }
}

/// Size/mime gate verdict (MEDIA-1/2, CAP-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum MediaGate {
    Ok { ok: bool },
    Err { ok: bool, error: MediaFailureCode },
}

/// MEDIA-1 / CAP-2: hard size cap.
pub fn check_media_size(size: i64, cfg: &MediaConfig) -> MediaGate {
    if size <= cfg.max_bytes {
        MediaGate::Ok { ok: true }
    } else {
        MediaGate::Err {
            ok: false,
            error: MediaFailureCode::Oversize,
        }
    }
}

/// MEDIA-2: reject a disallowed (or unrecognised) mimetype cleanly.
pub fn check_mime_allowed(mime: Option<&str>, cfg: &MediaConfig) -> MediaGate {
    match mime {
        Some(m) if cfg.allowed_mimes.iter().any(|a| a == m) => MediaGate::Ok { ok: true },
        _ => MediaGate::Err {
            ok: false,
            error: MediaFailureCode::UnsupportedCodec,
        },
    }
}

/// A parsed `mxc://server/media-id` URI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mxc {
    pub server_name: String,
    pub media_id: String,
}

/// Parse/validate an `mxc://server/media-id` URI (MEDIA-4/8/9). `None` when malformed.
pub fn parse_mxc(uri: &str) -> Option<Mxc> {
    let rest = uri.strip_prefix("mxc://")?;
    let idx = rest.find('/')?;
    let server = &rest[..idx];
    let media = &rest[idx + 1..];
    if server.is_empty() || media.is_empty() || media.contains('/') {
        return None;
    }
    Some(Mxc {
        server_name: server.to_string(),
        media_id: media.to_string(),
    })
}

/// True when `uri` is a well-formed MXC URI.
pub fn is_valid_mxc(uri: &str) -> bool {
    parse_mxc(uri).is_some()
}

/// Build an MXC URI from its parts.
pub fn build_mxc(server_name: &str, media_id: &str) -> String {
    format!("mxc://{server_name}/{media_id}")
}

/// MEDIA-3 transcode/thumbnail decision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscodeDecision {
    /// True when a codec conversion is required (e.g. SILK -> Opus/OGG).
    pub needed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_mime: Option<&'static str>,
    pub target_msg_type: &'static str,
    /// True when a thumbnail should be generated (video).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<bool>,
}

/// MEDIA-3: decide the Matrix-friendly transcode/thumbnail action for a mime.
pub fn transcode_decision(mime: &str) -> TranscodeDecision {
    match mime {
        "audio/x-silk" => TranscodeDecision {
            needed: true,
            target_mime: Some("audio/ogg"),
            target_msg_type: "m.audio",
            thumbnail: None,
        },
        "video/mp4" | "video/quicktime" | "video/webm" => TranscodeDecision {
            needed: false,
            target_mime: None,
            target_msg_type: "m.video",
            thumbnail: Some(true),
        },
        _ => TranscodeDecision {
            needed: false,
            target_mime: None,
            target_msg_type: msg_type_for_mime(mime),
            thumbnail: None,
        },
    }
}

/// MEDIA-6 caption-coalescing verdict.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum CoalesceDecision {
    Yes { coalesce: bool, into: &'static str },
    No { coalesce: bool },
}

/// MEDIA-6: caption coalescing within the configured windows.
pub fn coalesce_caption(
    arrival_kind: &str,
    prior_kind: &str,
    delta_ms: i64,
    cfg: &MediaConfig,
) -> CoalesceDecision {
    if delta_ms < 0 {
        return CoalesceDecision::No { coalesce: false };
    }
    if prior_kind == "media" && arrival_kind == "text" && delta_ms <= cfg.media_caption_window_ms {
        return CoalesceDecision::Yes {
            coalesce: true,
            into: "media",
        };
    }
    if prior_kind == "text" && arrival_kind == "media" && delta_ms <= cfg.text_media_window_ms {
        return CoalesceDecision::Yes {
            coalesce: true,
            into: "text",
        };
    }
    CoalesceDecision::No { coalesce: false }
}

/// Optional media dimensions/duration.
#[derive(Debug, Clone, Copy, Default)]
pub struct MediaDims {
    pub w: Option<i64>,
    pub h: Option<i64>,
    pub duration: Option<i64>,
}

/// The Matrix `info` object (MEDIA-4/7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MediaInfo {
    pub mimetype: String,
    pub size: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub w: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub h: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
}

/// Build the `info` object. MEDIA-7: a thumbnail-generation failure is skip-only —
/// pass `thumbnail_mxc` as `None` and `thumbnail_url` is omitted entirely.
pub fn build_media_info(
    mime: &str,
    size: i64,
    dims: MediaDims,
    thumbnail_mxc: Option<&str>,
) -> MediaInfo {
    MediaInfo {
        mimetype: mime.to_string(),
        size,
        w: dims.w,
        h: dims.h,
        duration: dims.duration,
        thumbnail_url: thumbnail_mxc
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string()),
    }
}

/// The emitted event content for an uploaded MXC object (MEDIA-4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MediaEventContent {
    pub msgtype: &'static str,
    pub body: String,
    pub url: String,
    pub info: MediaInfo,
}

/// MEDIA-4: the emitted event content for an uploaded MXC object.
pub fn build_media_event_content(mxc: &str, filename: &str, info: MediaInfo) -> MediaEventContent {
    let msgtype = msg_type_for_mime(&info.mimetype);
    MediaEventContent {
        msgtype,
        body: filename.to_string(),
        url: mxc.to_string(),
        info,
    }
}

/// The F.3 machine-readable error field (`im.matrix_china.media_error`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaErrorField {
    pub code: MediaFailureCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit_bytes: Option<i64>,
}

/// The `m.notice` placeholder carrying the machine-readable error (NOTICE-1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MediaFailureNotice {
    pub msgtype: &'static str,
    pub body: String,
    #[serde(rename = "im.matrix_china.media_error")]
    pub media_error: MediaErrorField,
}

/// Options for [`build_media_failure_notice`].
#[derive(Debug, Clone, Default)]
pub struct MediaFailureNoticeOptions {
    pub filename: Option<String>,
    pub remote_message_id: Option<String>,
    pub size_bytes: Option<i64>,
    pub limit_bytes: Option<i64>,
}

/// MEDIA-1 / MEDIA-9 / F.3: reject cleanly with an `m.notice` placeholder.
pub fn build_media_failure_notice(
    code: MediaFailureCode,
    opts: &MediaFailureNoticeOptions,
) -> MediaFailureNotice {
    let subject = match &opts.filename {
        Some(f) => format!("{f}: "),
        None => String::new(),
    };
    MediaFailureNotice {
        msgtype: "m.notice",
        body: format!("{}{}", subject, code.human()),
        media_error: MediaErrorField {
            code,
            remote_message_id: opts.remote_message_id.clone(),
            size_bytes: opts.size_bytes,
            limit_bytes: opts.limit_bytes,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_common_magics() {
        assert_eq!(
            sniff_mime_type(&[0xff, 0xd8, 0xff, 0xe0]),
            Some("image/jpeg")
        );
        assert_eq!(
            sniff_mime_type(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            Some("image/png")
        );
        assert_eq!(sniff_mime_type(&[0x00, 0x01, 0x02]), None);
    }

    #[test]
    fn mxc_round_trip_and_validation() {
        assert_eq!(
            parse_mxc("mxc://example.org/abc123"),
            Some(Mxc {
                server_name: "example.org".into(),
                media_id: "abc123".into()
            })
        );
        assert_eq!(parse_mxc("mxc://example.org/"), None);
        assert_eq!(parse_mxc("mxc://example.org/a/b"), None);
        assert!(is_valid_mxc(&build_mxc("h", "i")));
    }
}
