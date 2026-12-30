//! Typed contracts (DESIGN.md Part F). A native projection of `packages/core/src/types.ts`.

use serde::{Deserialize, Serialize};

/// The bridged chat platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Platform {
    #[serde(rename = "wechat_personal")]
    WechatPersonal,
    #[serde(rename = "wecom")]
    Wecom,
    #[serde(rename = "dingtalk")]
    Dingtalk,
}

/// Group admission mode (AMSS GA-*).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum GroupMode {
    #[serde(rename = "all")]
    All,
    #[serde(rename = "mention-only")]
    MentionOnly,
}
