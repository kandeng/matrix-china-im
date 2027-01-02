//! The synthetic [`FakeWechatBackend`] (design.md D.3.1). A scriptable, hermetic
//! [`WechatBackend`] that drives ALL offline/conformance/CI tests — no network, no
//! live WeChat, no `wechat-hub`. Tests push raw [`BackendEvent`]s, script the
//! connection/login state, and inspect recorded outbound sends.

use std::collections::VecDeque;
use std::sync::Mutex;

use async_trait::async_trait;

use crate::core::types::{
    AdapterCapabilities, AdapterStatus, OutboundMessage, SendResult, Transport,
};

use super::backend::{BackendError, BackendEvent, BackendResult, QrEvent, WechatBackend};

/// A tiny synthetic PNG payload standing in for a real QR image (the lifecycle
/// tests only assert byte round-trip + 0600 permissions, never decode it).
pub const FAKE_QR_PNG: &[u8] = b"\x89PNG\r\n\x1a\nfake-qr-payload";

/// The default QR TTL surfaced by [`FakeWechatBackend::request_login`] (~180s).
pub const FAKE_QR_TTL_MS: i64 = 180_000;

#[derive(Debug, Default)]
struct FakeInner {
    started: bool,
    connected: bool,
    accounts: i64,
    logged_out: bool,
    last_error: Option<String>,
    last_event_at: Option<i64>,
    events: VecDeque<BackendEvent>,
    sent: Vec<OutboundMessage>,
    login_requests: usize,
    /// When set, the next `send` returns this result (to script failures), then clears.
    next_send_result: Option<SendResult>,
    send_seq: u64,
}

/// The synthetic WeChat backend double.
#[derive(Debug)]
pub struct FakeWechatBackend {
    caps: AdapterCapabilities,
    inner: Mutex<FakeInner>,
}

impl Default for FakeWechatBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl FakeWechatBackend {
    /// A backend with WeChat-personal capabilities (group + media + replies).
    pub fn new() -> Self {
        Self::with_capabilities(AdapterCapabilities {
            group: true,
            media: true,
            replies: true,
            cards: true,
            max_media_bytes: 100 * 1024 * 1024,
            transport: Transport::Stream,
        })
    }

    pub fn with_capabilities(caps: AdapterCapabilities) -> Self {
        Self {
            caps,
            inner: Mutex::new(FakeInner::default()),
        }
    }

    /// Queue a raw event for the next [`WechatBackend::poll_events`].
    pub fn push_event(&self, ev: BackendEvent) -> &Self {
        self.inner.lock().unwrap().events.push_back(ev);
        self
    }

    /// Set the connection state the backend reports (accounts / logout flag).
    pub fn set_connection(&self, connected: bool, accounts: i64, logged_out: bool) -> &Self {
        let mut inner = self.inner.lock().unwrap();
        inner.connected = connected;
        inner.accounts = accounts;
        inner.logged_out = logged_out;
        self
    }

    /// Script the result of the NEXT `send` (e.g. a retriable failure).
    pub fn set_next_send_result(&self, result: SendResult) -> &Self {
        self.inner.lock().unwrap().next_send_result = Some(result);
        self
    }

    /// All outbound messages passed to `send`, in order.
    pub fn sent(&self) -> Vec<OutboundMessage> {
        self.inner.lock().unwrap().sent.clone()
    }

    /// How many times `request_login` was called.
    pub fn login_requests(&self) -> usize {
        self.inner.lock().unwrap().login_requests
    }

    /// Was `start` called (and `stop` not yet)?
    pub fn is_started(&self) -> bool {
        self.inner.lock().unwrap().started
    }
}

#[async_trait]
impl WechatBackend for FakeWechatBackend {
    fn capabilities(&self) -> AdapterCapabilities {
        self.caps
    }

    async fn start(&self) -> BackendResult<()> {
        let mut inner = self.inner.lock().unwrap();
        inner.started = true;
        // A persisted (non-logged-out) session resumes connected with one account.
        if !inner.logged_out {
            inner.connected = true;
            inner.accounts = inner.accounts.max(1);
        }
        Ok(())
    }

    async fn stop(&self) -> BackendResult<()> {
        let mut inner = self.inner.lock().unwrap();
        inner.started = false;
        inner.connected = false;
        Ok(())
    }

    async fn request_login(&self) -> BackendResult<()> {
        let mut inner = self.inner.lock().unwrap();
        inner.login_requests += 1;
        inner.events.push_back(BackendEvent::Qr(QrEvent::Generated {
            png: FAKE_QR_PNG.to_vec(),
            expires_in_ms: FAKE_QR_TTL_MS,
        }));
        Ok(())
    }

    async fn poll_events(&self) -> BackendResult<Vec<BackendEvent>> {
        let mut inner = self.inner.lock().unwrap();
        let drained: Vec<BackendEvent> = inner.events.drain(..).collect();
        // Track the last inbound event time (I.1 lastEventAt) from messages.
        for ev in &drained {
            if let BackendEvent::Message(m) = ev {
                if let Some(ts) = m.created_at {
                    if ts.is_finite() {
                        inner.last_event_at = Some(ts as i64);
                    }
                }
            }
        }
        Ok(drained)
    }

    async fn send(&self, out: &OutboundMessage) -> BackendResult<SendResult> {
        let mut inner = self.inner.lock().unwrap();
        if !inner.connected {
            return Err(BackendError::NotConnected);
        }
        inner.sent.push(out.clone());
        if let Some(scripted) = inner.next_send_result.take() {
            return Ok(scripted);
        }
        inner.send_seq += 1;
        Ok(SendResult::ok(Some(format!("wxmsg{}", inner.send_seq))))
    }

    async fn status(&self) -> AdapterStatus {
        let inner = self.inner.lock().unwrap();
        AdapterStatus {
            connected: inner.connected && !inner.logged_out,
            accounts: if inner.logged_out { 0 } else { inner.accounts },
            last_event_at: inner.last_event_at,
            last_error: inner.last_error.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::backend::{BackendMessage, BackendStatusEvent};
    use crate::core::types::Platform;

    fn out(text: &str) -> OutboundMessage {
        OutboundMessage {
            platform: Platform::WechatPersonal,
            remote_conversation_id: "wxid_abc".to_string(),
            sender_display_name: "Alice".to_string(),
            text: Some(text.to_string()),
            media: None,
            reply_to_remote_message_id: None,
        }
    }

    fn msg(id: &str) -> BackendMessage {
        BackendMessage {
            conversation_id: "wxid_abc".to_string(),
            conversation_name: None,
            conversation_type: None,
            sender_id: "wxid_abc".to_string(),
            sender_name: Some("Bob".to_string()),
            sender_avatar_url: None,
            message_id: id.to_string(),
            created_at: Some(1_700_000_000_000.0),
            text: Some("hi".to_string()),
            reply_to_message_id: None,
            mentions_self: false,
            quote_to_self: false,
            media: vec![],
        }
    }

    #[tokio::test]
    async fn start_connects_and_send_requires_connection() {
        let fake = FakeWechatBackend::new();
        // Before start: not connected → send fails.
        assert!(matches!(
            fake.send(&out("x")).await,
            Err(BackendError::NotConnected)
        ));
        fake.start().await.unwrap();
        assert!(fake.is_started());
        let status = fake.status().await;
        assert!(status.connected);
        assert_eq!(status.accounts, 1);

        let res = fake.send(&out("hello")).await.unwrap();
        assert!(res.ok);
        assert_eq!(res.remote_message_id.as_deref(), Some("wxmsg1"));
        assert_eq!(fake.sent().len(), 1);
    }

    #[tokio::test]
    async fn poll_drains_scripted_events_and_tracks_last_event_at() {
        let fake = FakeWechatBackend::new();
        fake.push_event(BackendEvent::Message(msg("m1")));
        fake.push_event(BackendEvent::Status(BackendStatusEvent {
            connected: true,
            accounts: 1,
            logged_out: false,
        }));
        let batch = fake.poll_events().await.unwrap();
        assert_eq!(batch.len(), 2);
        // Second poll is empty (drained).
        assert!(fake.poll_events().await.unwrap().is_empty());
        assert_eq!(fake.status().await.last_event_at, Some(1_700_000_000_000));
    }

    #[tokio::test]
    async fn request_login_emits_a_qr_generated_event() {
        let fake = FakeWechatBackend::new();
        fake.request_login().await.unwrap();
        assert_eq!(fake.login_requests(), 1);
        let batch = fake.poll_events().await.unwrap();
        match &batch[0] {
            BackendEvent::Qr(QrEvent::Generated { png, expires_in_ms }) => {
                assert_eq!(png, FAKE_QR_PNG);
                assert_eq!(*expires_in_ms, FAKE_QR_TTL_MS);
            }
            other => panic!("expected QrEvent::Generated, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn scripted_send_failure_is_returned_once() {
        let fake = FakeWechatBackend::new();
        fake.start().await.unwrap();
        fake.set_next_send_result(SendResult::err(true, "rate_limited"));
        let failed = fake.send(&out("a")).await.unwrap();
        assert!(!failed.ok && failed.retriable);
        // The scripted result is consumed; the next send succeeds normally.
        let ok = fake.send(&out("b")).await.unwrap();
        assert!(ok.ok);
    }

    #[tokio::test]
    async fn logout_is_reflected_in_status() {
        let fake = FakeWechatBackend::new();
        fake.start().await.unwrap();
        fake.set_connection(false, 0, true);
        let status = fake.status().await;
        assert!(!status.connected);
        assert_eq!(status.accounts, 0);
    }
}
