//! The Matrix client port (DESIGN.md E.1). An injectable seam over the mature
//! `matrix-sdk` `Client`: the real Synapse-backed implementation lands in Batch E,
//! while [`FakeMatrixClient`] gives the offline suite a hermetic, call-recording
//! double (no network, no live WeChat). `async-trait` dyn-erases the port so both
//! share one shape behind `Arc<dyn MatrixClient>`.
//!
//! Methods mirror the E.1 capability table exactly: portal `create_room`, AS
//! identity-asserted ghost `register_user` + profile, `send_event`/`send_state_event`
//! as a ghost, MXC `upload_media`/`download_media`, `invite`, G.4 display-name
//! resolution, and G.1-4a membership reconciliation.

use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::Value;

use crate::core::provisioning::{CreateRoomRequest, GhostRegister};

/// Errors surfaced by a [`MatrixClient`] operation.
#[derive(Debug, thiserror::Error)]
pub enum MatrixError {
    #[error("homeserver returned {status}: {body}")]
    Http { status: u16, body: String },
    #[error("not found: {0}")]
    NotFound(String),
    #[error("media error: {0}")]
    Media(String),
    #[error("{0}")]
    Other(String),
}

/// Convenience alias for [`MatrixClient`] results.
pub type MatrixResult<T> = Result<T, MatrixError>;

/// A room member's membership state (G.1 step 4a reconciliation).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Membership {
    Join,
    Invite,
    Leave,
    Ban,
}

/// One `(user_id, membership)` entry of a room's member list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberState {
    pub user_id: String,
    pub membership: Membership,
}

/// The Matrix homeserver client seam (E.1). Implementations: the real
/// `matrix-sdk`-backed client (Batch E) and [`FakeMatrixClient`] (tests).
#[async_trait]
pub trait MatrixClient: Send + Sync {
    /// E.2 portal creation as the AS bot; returns the new `room_id`.
    async fn create_room(&self, req: &CreateRoomRequest) -> MatrixResult<String>;

    /// AS identity-asserted ghost register (`type: m.login.application_service`).
    async fn register_user(&self, register: &GhostRegister) -> MatrixResult<()>;

    /// `PUT /profile/{userId}/displayname` (as the ghost's virtual client).
    async fn set_display_name(&self, user_id: &str, display_name: &str) -> MatrixResult<()>;

    /// `PUT /profile/{userId}/avatar_url` (MXC).
    async fn set_avatar_url(&self, user_id: &str, mxc: &str) -> MatrixResult<()>;

    /// Idempotent invite (E.2 auto-invite / G.1 4a re-invite).
    async fn invite(&self, room_id: &str, user_id: &str) -> MatrixResult<()>;

    /// Send a timeline event as `sender`; returns the `event_id`.
    async fn send_event(
        &self,
        room_id: &str,
        sender: &str,
        event_type: &str,
        content: &Value,
    ) -> MatrixResult<String>;

    /// Send a state event as `sender` (e.g. `im.matrix_china.portal`); returns id.
    async fn send_state_event(
        &self,
        room_id: &str,
        sender: &str,
        event_type: &str,
        state_key: &str,
        content: &Value,
    ) -> MatrixResult<String>;

    /// G.4 step 2: global profile display name (`None` when unset).
    async fn get_display_name(&self, user_id: &str) -> MatrixResult<Option<String>>;

    /// G.4 step 1: room-specific `m.room.member` display name (`None` when unset).
    async fn get_room_member_display_name(
        &self,
        room_id: &str,
        user_id: &str,
    ) -> MatrixResult<Option<String>>;

    /// G.1 step 4a: the room's current member list for reconcile/re-invite.
    async fn get_members(&self, room_id: &str) -> MatrixResult<Vec<MemberState>>;

    /// F.1 inbound step 4: upload bytes → `mxc://` URI (as `sender`).
    async fn upload_media(
        &self,
        sender: &str,
        mimetype: &str,
        bytes: &[u8],
    ) -> MatrixResult<String>;

    /// F.1 outbound step 2: download an `mxc://` URI's bytes.
    async fn download_media(&self, mxc: &str) -> MatrixResult<Vec<u8>>;
}

/// A recorded [`MatrixClient`] invocation (for test assertions).
#[derive(Debug, Clone, PartialEq)]
pub enum Call {
    CreateRoom(CreateRoomRequest),
    RegisterUser(GhostRegister),
    SetDisplayName(String, String),
    SetAvatarUrl(String, String),
    Invite(String, String),
    SendEvent(String, String, String, Value),
    SendStateEvent(String, String, String, String, Value),
    GetDisplayName(String),
    GetRoomMemberDisplayName(String, String),
    GetMembers(String),
    UploadMedia(String, String, usize),
    DownloadMedia(String),
}

#[derive(Debug, Default)]
struct FakeInner {
    calls: Vec<Call>,
    next_room_id: String,
    event_seq: u64,
    mxc_seq: u64,
    profile_names: HashMap<String, String>,
    member_names: HashMap<(String, String), String>,
    members: HashMap<String, Vec<MemberState>>,
    media: HashMap<String, Vec<u8>>,
}

/// A hermetic, call-recording [`MatrixClient`] double. Canned responses are set
/// up-front; every invocation is recorded and inspectable via [`FakeMatrixClient::calls`].
#[derive(Debug, Default)]
pub struct FakeMatrixClient {
    inner: Mutex<FakeInner>,
}

impl FakeMatrixClient {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(FakeInner {
                next_room_id: "!room:localhost".to_string(),
                ..FakeInner::default()
            }),
        }
    }

    /// Set the `room_id` returned by the next [`MatrixClient::create_room`].
    pub fn with_room_id(self, room_id: &str) -> Self {
        self.inner.lock().unwrap().next_room_id = room_id.to_string();
        self
    }

    /// Seed a global profile display name (G.4 step 2 response).
    pub fn with_profile_name(self, user_id: &str, name: &str) -> Self {
        self.inner
            .lock()
            .unwrap()
            .profile_names
            .insert(user_id.to_string(), name.to_string());
        self
    }

    /// Seed a room member's display name (G.4 step 1 response).
    pub fn with_member_name(self, room_id: &str, user_id: &str, name: &str) -> Self {
        self.inner
            .lock()
            .unwrap()
            .member_names
            .insert((room_id.to_string(), user_id.to_string()), name.to_string());
        self
    }

    /// Seed a room's member list (G.1 step 4a response).
    pub fn with_members(self, room_id: &str, members: Vec<MemberState>) -> Self {
        self.inner
            .lock()
            .unwrap()
            .members
            .insert(room_id.to_string(), members);
        self
    }

    /// Seed downloadable media for an MXC URI.
    pub fn with_media(self, mxc: &str, bytes: Vec<u8>) -> Self {
        self.inner
            .lock()
            .unwrap()
            .media
            .insert(mxc.to_string(), bytes);
        self
    }

    /// All recorded calls, in invocation order.
    pub fn calls(&self) -> Vec<Call> {
        self.inner.lock().unwrap().calls.clone()
    }

    fn push(&self, call: Call) {
        self.inner.lock().unwrap().calls.push(call);
    }
}

#[async_trait]
impl MatrixClient for FakeMatrixClient {
    async fn create_room(&self, req: &CreateRoomRequest) -> MatrixResult<String> {
        self.push(Call::CreateRoom(req.clone()));
        Ok(self.inner.lock().unwrap().next_room_id.clone())
    }

    async fn register_user(&self, register: &GhostRegister) -> MatrixResult<()> {
        self.push(Call::RegisterUser(register.clone()));
        Ok(())
    }

    async fn set_display_name(&self, user_id: &str, display_name: &str) -> MatrixResult<()> {
        self.push(Call::SetDisplayName(
            user_id.to_string(),
            display_name.to_string(),
        ));
        Ok(())
    }

    async fn set_avatar_url(&self, user_id: &str, mxc: &str) -> MatrixResult<()> {
        self.push(Call::SetAvatarUrl(user_id.to_string(), mxc.to_string()));
        Ok(())
    }

    async fn invite(&self, room_id: &str, user_id: &str) -> MatrixResult<()> {
        self.push(Call::Invite(room_id.to_string(), user_id.to_string()));
        Ok(())
    }

    async fn send_event(
        &self,
        room_id: &str,
        sender: &str,
        event_type: &str,
        content: &Value,
    ) -> MatrixResult<String> {
        self.push(Call::SendEvent(
            room_id.to_string(),
            sender.to_string(),
            event_type.to_string(),
            content.clone(),
        ));
        let mut inner = self.inner.lock().unwrap();
        inner.event_seq += 1;
        Ok(format!("$evt{}", inner.event_seq))
    }

    async fn send_state_event(
        &self,
        room_id: &str,
        sender: &str,
        event_type: &str,
        state_key: &str,
        content: &Value,
    ) -> MatrixResult<String> {
        self.push(Call::SendStateEvent(
            room_id.to_string(),
            sender.to_string(),
            event_type.to_string(),
            state_key.to_string(),
            content.clone(),
        ));
        let mut inner = self.inner.lock().unwrap();
        inner.event_seq += 1;
        Ok(format!("$state{}", inner.event_seq))
    }

    async fn get_display_name(&self, user_id: &str) -> MatrixResult<Option<String>> {
        self.push(Call::GetDisplayName(user_id.to_string()));
        Ok(self
            .inner
            .lock()
            .unwrap()
            .profile_names
            .get(user_id)
            .cloned())
    }

    async fn get_room_member_display_name(
        &self,
        room_id: &str,
        user_id: &str,
    ) -> MatrixResult<Option<String>> {
        self.push(Call::GetRoomMemberDisplayName(
            room_id.to_string(),
            user_id.to_string(),
        ));
        Ok(self
            .inner
            .lock()
            .unwrap()
            .member_names
            .get(&(room_id.to_string(), user_id.to_string()))
            .cloned())
    }

    async fn get_members(&self, room_id: &str) -> MatrixResult<Vec<MemberState>> {
        self.push(Call::GetMembers(room_id.to_string()));
        Ok(self
            .inner
            .lock()
            .unwrap()
            .members
            .get(room_id)
            .cloned()
            .unwrap_or_default())
    }

    async fn upload_media(
        &self,
        sender: &str,
        mimetype: &str,
        bytes: &[u8],
    ) -> MatrixResult<String> {
        self.push(Call::UploadMedia(
            sender.to_string(),
            mimetype.to_string(),
            bytes.len(),
        ));
        let mut inner = self.inner.lock().unwrap();
        inner.mxc_seq += 1;
        let mxc = format!("mxc://localhost/fake{}", inner.mxc_seq);
        inner.media.insert(mxc.clone(), bytes.to_vec());
        Ok(mxc)
    }

    async fn download_media(&self, mxc: &str) -> MatrixResult<Vec<u8>> {
        self.push(Call::DownloadMedia(mxc.to_string()));
        self.inner
            .lock()
            .unwrap()
            .media
            .get(mxc)
            .cloned()
            .ok_or_else(|| MatrixError::NotFound(mxc.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::provisioning::default_portal_config;
    use crate::core::types::Platform;
    use serde_json::json;

    #[tokio::test]
    async fn records_calls_and_returns_canned_values() {
        let fake = FakeMatrixClient::new()
            .with_room_id("!portal:localhost")
            .with_profile_name("@alice:localhost", "Alice")
            .with_media("mxc://localhost/x", vec![1, 2, 3]);

        let room = fake
            .create_room(&crate::core::provisioning::build_portal_creation_request(
                &PortalArgs::sample(),
                &default_portal_config(),
            ))
            .await
            .unwrap();
        assert_eq!(room, "!portal:localhost");

        let event_id = fake
            .send_event(
                "!portal:localhost",
                "@wx_bob:localhost",
                "m.room.message",
                &json!({"body":"hi"}),
            )
            .await
            .unwrap();
        assert_eq!(event_id, "$evt1");

        assert_eq!(
            fake.get_display_name("@alice:localhost")
                .await
                .unwrap()
                .as_deref(),
            Some("Alice")
        );
        assert_eq!(
            fake.download_media("mxc://localhost/x").await.unwrap(),
            vec![1, 2, 3]
        );

        let mxc = fake
            .upload_media("@wx_bob:localhost", "image/png", &[9, 9])
            .await
            .unwrap();
        assert!(mxc.starts_with("mxc://localhost/fake"));

        let calls = fake.calls();
        assert!(matches!(calls[0], Call::CreateRoom(_)));
        assert!(matches!(calls[1], Call::SendEvent(..)));
        assert!(matches!(calls[2], Call::GetDisplayName(_)));
        assert!(matches!(calls[3], Call::DownloadMedia(_)));
        assert!(matches!(calls[4], Call::UploadMedia(_, _, 2)));
    }

    #[tokio::test]
    async fn download_unknown_media_is_not_found() {
        let fake = FakeMatrixClient::new();
        let err = fake
            .download_media("mxc://localhost/missing")
            .await
            .unwrap_err();
        assert!(matches!(err, MatrixError::NotFound(_)));
    }

    /// Local helper so the test does not depend on Batch-E adapter glue.
    struct PortalArgs;
    impl PortalArgs {
        fn sample() -> crate::core::provisioning::PortalParams {
            crate::core::provisioning::PortalParams {
                platform: Platform::WechatPersonal,
                remote_conversation_id: "12345@chatroom".to_string(),
                conversation_name: "Friends".to_string(),
                is_group: true,
            }
        }
    }
}
