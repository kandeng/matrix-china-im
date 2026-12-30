//! AMSS QUOTE-* : `m.relates_to` construction and the unmapped-reference text
//! fallback (DESIGN.md G.1 step 6). Mirrors `packages/core/src/relates.ts`.
//! (`reverseMapReply` needs the mapping store and lands with Batch B.)

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InReplyToRef {
    pub event_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InReplyTo {
    #[serde(rename = "m.in_reply_to")]
    pub m_in_reply_to: InReplyToRef,
}

/// QUOTE-1: build the relation when the reference resolves; else `None` (QUOTE-2).
pub fn build_in_reply_to(matrix_event_id: Option<&str>) -> Option<InReplyTo> {
    matrix_event_id
        .filter(|s| !s.is_empty())
        .map(|id| InReplyTo {
            m_in_reply_to: InReplyToRef {
                event_id: id.to_string(),
            },
        })
}

/// QUOTE-2: inline attribution used when the referenced message was never mirrored
/// (no `event_mapping` row). Never a broken `m.relates_to`; never retroactively
/// create a ghost.
pub fn quote_fallback_line(sender_display_name: Option<&str>, quoted_text: Option<&str>) -> String {
    match (sender_display_name, quoted_text) {
        (Some(name), Some(text)) if !name.is_empty() && !text.is_empty() => {
            format!("> [{name}]: {text}")
        }
        _ => "> (replying to an unmirrored message)".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_reply_to_only_when_resolved() {
        assert!(build_in_reply_to(None).is_none());
        assert!(build_in_reply_to(Some("$abc")).is_some());
        let v = serde_json::to_value(build_in_reply_to(Some("$abc")).unwrap()).unwrap();
        assert_eq!(v["m.in_reply_to"]["event_id"], "$abc");
    }

    #[test]
    fn fallback_line() {
        assert_eq!(
            quote_fallback_line(Some("Alice"), Some("hi")),
            "> [Alice]: hi"
        );
        assert_eq!(
            quote_fallback_line(None, Some("hi")),
            "> (replying to an unmirrored message)"
        );
    }
}
