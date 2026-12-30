//! Media handling (DESIGN.md Part F.1/F.3, I.4).
//!
//! Pure, hermetic helpers only:
//! - `mxc://` URI parse/validate (the wire type is `ruma::MxcUri`; we keep a
//!   minimal projection so the layer stays dependency-light).
//! - the F.3 media-error code enum surfaced in the in-room `m.notice` placeholder.
//! - ffmpeg transcode argument construction (I.4). The actual spawn runs through
//!   [`transcode`] on `tokio::process::Command`; argument building is unit-tested
//!   here without invoking ffmpeg, so CI stays hermetic.
//!
//! MXC upload/download + retention are delegated to the [`crate::matrix::client`]
//! port and Synapse respectively (MXC retention is an explicit NON-GOAL, F.1).

use serde::{Deserialize, Serialize};

/// A parsed `mxc://<server-name>/<media-id>` content URI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MxcUri {
    pub server_name: String,
    pub media_id: String,
}

impl std::fmt::Display for MxcUri {
    /// Re-render as the canonical `mxc://server/media-id` string.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "mxc://{}/{}", self.server_name, self.media_id)
    }
}

/// Parse + validate an `mxc://` URI. Returns [`None`] when the scheme is wrong,
/// either component is empty, or the media id contains a further `/`.
pub fn parse_mxc(uri: &str) -> Option<MxcUri> {
    let rest = uri.strip_prefix("mxc://")?;
    let (server_name, media_id) = rest.split_once('/')?;
    if server_name.is_empty() || media_id.is_empty() || media_id.contains('/') {
        return None;
    }
    Some(MxcUri {
        server_name: server_name.to_string(),
        media_id: media_id.to_string(),
    })
}

/// Is `uri` a well-formed `mxc://` content URI?
pub fn is_valid_mxc(uri: &str) -> bool {
    parse_mxc(uri).is_some()
}

/// F.3 media-error code enum, embedded in the placeholder notice's machine field
/// `im.matrix_china.media_error.code`. Wire strings match the TS core exactly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaErrorCode {
    Expired,
    DownloadFailed,
    Corrupt,
    UnsupportedCodec,
    Oversize,
    TranscodeFailed,
    UploadFailed,
}

impl MediaErrorCode {
    /// The stable wire string.
    pub fn as_str(self) -> &'static str {
        match self {
            MediaErrorCode::Expired => "expired",
            MediaErrorCode::DownloadFailed => "download_failed",
            MediaErrorCode::Corrupt => "corrupt",
            MediaErrorCode::UnsupportedCodec => "unsupported_codec",
            MediaErrorCode::Oversize => "oversize",
            MediaErrorCode::TranscodeFailed => "transcode_failed",
            MediaErrorCode::UploadFailed => "upload_failed",
        }
    }
}

/// The transcode target profile (I.4). Each maps to a fixed ffmpeg codec/format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TranscodeTarget {
    /// Matrix-friendly audio: Opus in an OGG container (`m.audio`).
    OpusOgg,
    /// WeChat voice: SILK (handled by `wechat-media`, not ffmpeg — placeholder).
    Silk,
    /// Normalize an image (re-encode to the same container, strip metadata).
    ImageNormalize,
}

impl TranscodeTarget {
    /// The ffmpeg output format/codec args for this target (empty for targets
    /// ffmpeg cannot handle, e.g. SILK, which route through `wechat-media`).
    pub fn ffmpeg_output_args(self) -> &'static [&'static str] {
        match self {
            TranscodeTarget::OpusOgg => &["-c:a", "libopus", "-f", "ogg"],
            TranscodeTarget::ImageNormalize => &["-map_metadata", "-1"],
            TranscodeTarget::Silk => &[],
        }
    }

    /// Can ffmpeg perform this transcode, or does it route to another backend?
    pub fn is_ffmpeg(self) -> bool {
        !self.ffmpeg_output_args().is_empty()
    }
}

/// Build the ffmpeg argv for `input -> output` at `target` (I.4). Pure: never
/// spawns. Returns [`None`] when the target is not ffmpeg-backed (e.g. SILK).
///
/// `-y` overwrites the (bridge-private, ephemeral) temp output; `-i` is the
/// input; target-specific codec/format args follow; the output path is last.
pub fn build_ffmpeg_args(
    input: &str,
    output: &str,
    target: TranscodeTarget,
) -> Option<Vec<String>> {
    if !target.is_ffmpeg() {
        return None;
    }
    let mut args = vec!["-y".to_string(), "-i".to_string(), input.to_string()];
    args.extend(target.ffmpeg_output_args().iter().map(|s| s.to_string()));
    args.push(output.to_string());
    Some(args)
}

/// Run ffmpeg for `input -> output` at `target` (I.4). Returns the process stderr
/// on a non-zero exit so the caller can surface `code:"transcode_failed"` (F.3).
///
/// Real process spawn — exercised only in integration (Batch E), never in the
/// hermetic unit suite. Non-ffmpeg targets are a programming error here.
pub async fn transcode(input: &str, output: &str, target: TranscodeTarget) -> Result<(), String> {
    let args = build_ffmpeg_args(input, output, target)
        .ok_or_else(|| format!("target {:?} is not ffmpeg-backed", target))?;
    let out = tokio::process::Command::new("ffmpeg")
        .args(&args)
        .output()
        .await
        .map_err(|e| format!("ffmpeg spawn failed: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_valid_mxc() {
        let m = parse_mxc("mxc://localhost/abcDEF123").unwrap();
        assert_eq!(m.server_name, "localhost");
        assert_eq!(m.media_id, "abcDEF123");
        assert_eq!(m.to_string(), "mxc://localhost/abcDEF123");
        assert!(is_valid_mxc("mxc://example.com/x"));
    }

    #[test]
    fn rejects_malformed_mxc() {
        assert!(parse_mxc("http://localhost/x").is_none());
        assert!(parse_mxc("mxc://localhost").is_none());
        assert!(parse_mxc("mxc:///x").is_none());
        assert!(parse_mxc("mxc://localhost/").is_none());
        assert!(parse_mxc("mxc://localhost/a/b").is_none());
        assert!(!is_valid_mxc("mxc://"));
    }

    #[test]
    fn media_error_codes_are_snake_case() {
        assert_eq!(MediaErrorCode::DownloadFailed.as_str(), "download_failed");
        assert_eq!(
            MediaErrorCode::UnsupportedCodec.as_str(),
            "unsupported_codec"
        );
        let json = serde_json::to_string(&MediaErrorCode::TranscodeFailed).unwrap();
        assert_eq!(json, "\"transcode_failed\"");
    }

    #[test]
    fn builds_opus_ogg_ffmpeg_args() {
        let args =
            build_ffmpeg_args("/tmp/in.silk", "/tmp/out.ogg", TranscodeTarget::OpusOgg).unwrap();
        assert_eq!(
            args,
            vec![
                "-y",
                "-i",
                "/tmp/in.silk",
                "-c:a",
                "libopus",
                "-f",
                "ogg",
                "/tmp/out.ogg"
            ]
        );
    }

    #[test]
    fn silk_is_not_ffmpeg_backed() {
        assert!(!TranscodeTarget::Silk.is_ffmpeg());
        assert!(build_ffmpeg_args("in", "out", TranscodeTarget::Silk).is_none());
    }
}
