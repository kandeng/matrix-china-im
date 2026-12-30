//! CARD-* DingTalk card / richText normalization (DESIGN.md G.5). Pure logic:
//! a richText/card normalizes to a standard `m.text` (CARD-1: + an HTML
//! `formatted_body`, HTML-escaped per SANITIZE-5) plus zero-or-more `m.image`
//! parts in source order; an optional custom event is ADDITIVE-only (CARD-2);
//! with `dingtalk_render_cards` off it degrades to plain text, never a drop
//! (CARD-3). Mirrors `packages/core/src/card.ts`.

use serde::{Deserialize, Serialize};

use super::sanitize::{sanitize_remote_string, SanitizeOptions};

/// A richText part: either text or a picture handle.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum RichPart {
    Text {
        text: String,
    },
    Picture {
        /// Platform media handle (DingTalk `downloadCode`).
        #[serde(rename = "downloadCode")]
        download_code: String,
        /// Populated after the picture is uploaded to Matrix (MXC).
        #[serde(default)]
        mxc: Option<String>,
        #[serde(default)]
        filename: Option<String>,
    },
}

/// Card normalization input.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CardInput {
    #[serde(default)]
    pub title: Option<String>,
    pub parts: Vec<RichPart>,
}

/// Card normalization configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardConfig {
    /// `dingtalk_render_cards`: CARD-1 (on) vs CARD-3 plain-text (off).
    pub render_cards: bool,
    /// CARD-2 additive custom event (default off).
    #[serde(default)]
    pub emit_custom_event: Option<bool>,
}

/// The aggregated `m.text` event content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CardTextEvent {
    pub msgtype: &'static str,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub formatted_body: Option<String>,
}

/// An `m.image` event content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CardImageEvent {
    pub msgtype: &'static str,
    pub body: String,
    pub url: String,
}

/// The additive custom-event content (CARD-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CardCustomContent {
    pub title: String,
    pub truncated: bool,
}

/// The additive custom event (CARD-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CardCustomEvent {
    #[serde(rename = "type")]
    pub event_type: &'static str,
    pub content: CardCustomContent,
}

/// A normalized card event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CardEvent {
    Text { content: CardTextEvent },
    Image { content: CardImageEvent },
    Custom { content: CardCustomEvent },
}

/// The normalization result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CardNormalization {
    pub events: Vec<CardEvent>,
}

const BODY_MAX: usize = 4096;

fn plain(s: &str) -> String {
    sanitize_remote_string(
        s,
        &SanitizeOptions {
            max_length: BODY_MAX,
            guard_prefix: false,
            html_escape: false,
            empty_fallback: String::new(),
        },
    )
}

fn html(s: &str) -> String {
    sanitize_remote_string(
        s,
        &SanitizeOptions {
            max_length: BODY_MAX,
            guard_prefix: false,
            html_escape: true, // SANITIZE-5
            empty_fallback: String::new(),
        },
    )
}

fn text_lines(input: &CardInput) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    let title = plain(input.title.as_deref().unwrap_or(""));
    if !title.is_empty() {
        lines.push(title);
    }
    for p in &input.parts {
        if let RichPart::Text { text } = p {
            let t = plain(text);
            if !t.is_empty() {
                lines.push(t);
            }
        }
    }
    lines
}

fn html_lines(input: &CardInput) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    let title = html(input.title.as_deref().unwrap_or(""));
    if !title.is_empty() {
        lines.push(title);
    }
    for p in &input.parts {
        if let RichPart::Text { text } = p {
            let t = html(text);
            if !t.is_empty() {
                lines.push(t);
            }
        }
    }
    lines
}

/// Build the aggregated `m.text` event (CARD-1 HTML vs CARD-3 plain).
pub fn build_card_text_event(input: &CardInput, cfg: &CardConfig) -> Option<CardTextEvent> {
    let lines = text_lines(input);
    if lines.is_empty() {
        return None; // image-only card: no empty text event
    }
    let body = lines.join("\n");
    if cfg.render_cards {
        Some(CardTextEvent {
            msgtype: "m.text",
            body,
            format: Some("org.matrix.custom.html"),
            formatted_body: Some(html_lines(input).join("<br>")),
        })
    } else {
        // CARD-3: plain text, never a drop.
        Some(CardTextEvent {
            msgtype: "m.text",
            body,
            format: None,
            formatted_body: None,
        })
    }
}

/// Normalize a richText/card into Matrix events: one `m.text` (if any text) then
/// one `m.image` per picture in source order, then the additive custom event.
pub fn normalize_rich_text(input: &CardInput, cfg: &CardConfig) -> CardNormalization {
    let mut events: Vec<CardEvent> = Vec::new();

    if let Some(text) = build_card_text_event(input, cfg) {
        events.push(CardEvent::Text { content: text });
    }

    for p in &input.parts {
        if let RichPart::Picture {
            download_code,
            mxc,
            filename,
        } = p
        {
            events.push(CardEvent::Image {
                content: CardImageEvent {
                    msgtype: "m.image",
                    body: filename.clone().unwrap_or_else(|| download_code.clone()),
                    url: mxc.clone().unwrap_or_default(),
                },
            });
        }
    }

    if cfg.emit_custom_event == Some(true) {
        // CARD-2: additive-only; consumers MUST ignore unknown custom events.
        events.push(CardEvent::Custom {
            content: CardCustomEvent {
                event_type: "im.matrix_china.card",
                content: CardCustomContent {
                    title: plain(input.title.as_deref().unwrap_or("")),
                    truncated: false,
                },
            },
        });
    }

    CardNormalization { events }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_on_emits_html_then_images_in_order() {
        let input: CardInput = serde_json::from_value(serde_json::json!({
            "title": "Report",
            "parts": [
                { "type": "text", "text": "Hello" },
                { "type": "picture", "downloadCode": "dl_1", "mxc": "mxc://example.org/abc", "filename": "pic.png" },
                { "type": "text", "text": "World" }
            ]
        }))
        .unwrap();
        let out = normalize_rich_text(
            &input,
            &CardConfig {
                render_cards: true,
                emit_custom_event: None,
            },
        );
        let v = serde_json::to_value(&out).unwrap();
        assert_eq!(v["events"][0]["content"]["body"], "Report\nHello\nWorld");
        assert_eq!(
            v["events"][0]["content"]["formatted_body"],
            "Report<br>Hello<br>World"
        );
        assert_eq!(v["events"][1]["content"]["url"], "mxc://example.org/abc");
    }
}
