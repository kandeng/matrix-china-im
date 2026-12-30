//! AMSS SANITIZE-* : normalization of remote-supplied strings at ingress.
//! Mirrors `packages/core/src/sanitize.ts` exactly (order of operations matters).

use unicode_normalization::UnicodeNormalization;

/// Options for [`sanitize_remote_string`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SanitizeOptions {
    /// SANITIZE-4 length cap (characters).
    pub max_length: usize,
    /// SANITIZE-6 prefix-spoofing guard (strip `[`/`]`).
    pub guard_prefix: bool,
    /// SANITIZE-5 HTML-escape for `format:`-HTML bodies.
    pub html_escape: bool,
    /// SANITIZE-7 value used when the result is empty.
    pub empty_fallback: String,
}

impl Default for SanitizeOptions {
    fn default() -> Self {
        Self {
            max_length: 100,
            guard_prefix: false,
            html_escape: false,
            empty_fallback: String::new(),
        }
    }
}

/// SANITIZE-1: DEL + C1 (7F-9F) and C0 (00-1F).
fn is_control(c: char) -> bool {
    matches!(c as u32, 0x0000..=0x001F | 0x007F..=0x009F)
}

/// SANITIZE-1: bidi overrides / isolates.
fn is_bidi(c: char) -> bool {
    matches!(c as u32, 0x202A..=0x202E | 0x2066..=0x2069)
}

/// Collapse whitespace runs to a single space and trim (SANITIZE-2).
fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn escape_html(s: &str) -> String {
    // `&` must be replaced first so later replacements are not re-escaped.
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

/// Normalize a remote-supplied string per AMSS SANITIZE-1..7.
/// Pure and deterministic; asserted by the shared conformance fixtures.
pub fn sanitize_remote_string(raw: &str, opts: &SanitizeOptions) -> String {
    // SANITIZE-1: strip bidi overrides, then C0/DEL/C1 controls.
    let mut s: String = raw.chars().filter(|c| !is_bidi(*c)).collect();
    s = s.chars().filter(|c| !is_control(*c)).collect();
    // SANITIZE-3: NFKC.
    s = s.nfkc().collect::<String>();
    // SANITIZE-2: collapse whitespace runs + trim.
    s = collapse_ws(&s);
    // SANITIZE-6: prefix-spoofing guard.
    if opts.guard_prefix {
        s = s.chars().filter(|c| *c != '[' && *c != ']').collect();
        s = s.trim().to_string();
    }
    // SANITIZE-4: length cap (characters), preserving room for the ellipsis.
    let count = s.chars().count();
    if count > opts.max_length {
        let take = opts.max_length.saturating_sub(1);
        let truncated: String = s.chars().take(take).collect();
        s = truncated + "\u{2026}";
    }
    // SANITIZE-7: empty fallback.
    if s.is_empty() {
        s = opts.empty_fallback.clone();
    }
    // SANITIZE-5: HTML escape.
    if opts.html_escape {
        s = escape_html(&s);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(
        max_length: usize,
        guard_prefix: bool,
        html_escape: bool,
        empty: &str,
    ) -> SanitizeOptions {
        SanitizeOptions {
            max_length,
            guard_prefix,
            html_escape,
            empty_fallback: empty.to_string(),
        }
    }

    #[test]
    fn strips_control_and_bidi() {
        assert_eq!(
            sanitize_remote_string("a\u{1}b\u{202e}c", &opts(100, false, false, "")),
            "abc"
        );
    }

    #[test]
    fn length_cap_keeps_ellipsis() {
        assert_eq!(
            sanitize_remote_string("abcdefghij", &opts(5, false, false, "")),
            "abcd\u{2026}"
        );
    }

    #[test]
    fn html_escape_order_is_stable() {
        assert_eq!(
            sanitize_remote_string("<b>&\"x\"</b>", &opts(100, false, true, "")),
            "&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;"
        );
    }
}
