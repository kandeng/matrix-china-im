//! The live, Synapse-backed [`MatrixClient`] (DESIGN.md Part E.1, D.3.1 option A).
//!
//! `matrix-sdk-appservice` is UNPUBLISHED, and `matrix-sdk`'s typed high-level
//! Room APIs are single-user and sync-dependent — neither fits an *appservice*,
//! which acts as MANY namespaced ghosts without keeping a sync loop. So
//! [`LiveMatrixClient`] uses the mature `matrix_sdk::Client` purely as a
//! **backbone**: it supplies the validated homeserver base URL and a shared,
//! connection-pooled `reqwest` handle (`http_client().raw()`). Every capability
//! in the E.1 port is then issued as a raw Client-Server API call carrying:
//!
//!   - `Authorization: Bearer <as_token>` (the appservice token), and
//!   - the `?user_id=<ghost>` impersonation override for writes performed on
//!     behalf of a namespaced ghost (send/state/profile/media-upload).
//!
//! Bodies are plain `serde_json`; MXC URIs go through [`crate::matrix::media`].
//! Transient failures (429/5xx/connect/timeout) are retried with exponential
//! backoff honouring `Retry-After`. Media uses the *authenticated* endpoints
//! (`/_matrix/client/v1/media/*`) that a modern Synapse expects from an AS.
//!
//! The offline suite drives this against a local `axum` stub homeserver (no
//! Synapse, no network egress) to assert request-shaping, auth, the `user_id`
//! override, retry/backoff, and error mapping.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use reqwest::header::{HeaderMap, CONTENT_TYPE, RETRY_AFTER};
use serde_json::{json, Value};

use crate::core::provisioning::{CreateRoomRequest, GhostRegister};

use super::client::{
    parse_power_levels, MatrixClient, MatrixError, MatrixResult, MemberState, Membership,
    RoomPowerLevels,
};
use super::media::parse_mxc;

/// Default retry budget for transient homeserver failures.
const DEFAULT_MAX_ATTEMPTS: u32 = 4;
/// Default exponential-backoff base (ms); capped per-attempt inside [`backoff_delay`].
const DEFAULT_BACKOFF_MS: u64 = 250;
/// Hard ceiling on a single backoff sleep (ms).
const MAX_BACKOFF_MS: u64 = 30_000;

/// The real homeserver client: a `matrix_sdk::Client` backbone plus the
/// appservice `as_token`, issuing AS-impersonated CS-API calls over shared
/// `reqwest`. Construct via [`LiveMatrixClient::new`]; it is `Send + Sync` and
/// cheap to clone into `Arc<dyn MatrixClient>`.
pub struct LiveMatrixClient {
    /// matrix-sdk Client: homeserver base URL + shared reqwest handle. We never
    /// use its typed single-user APIs (unsuitable for an appservice).
    sdk: matrix_sdk::Client,
    /// The appservice `as_token` presented as `Authorization: Bearer`.
    as_token: String,
    /// Retry budget for transient (429/5xx/connect) failures.
    max_attempts: u32,
    /// Exponential-backoff base in ms.
    backoff_ms: u64,
    /// Monotonic counter feeding the send `txnId` (idempotency key).
    txn_seq: AtomicU64,
    /// Process-unique `txnId` prefix so ids never collide across restarts.
    txn_prefix: String,
}

impl LiveMatrixClient {
    /// Build a client for `homeserver` (base URL, e.g. `http://127.0.0.1:8008`)
    /// using `as_token` as the appservice credential. The matrix-sdk Client is
    /// constructed UNAUTHENTICATED (no login/sync); it only anchors the URL +
    /// HTTP stack.
    pub async fn new(homeserver: reqwest::Url, as_token: impl Into<String>) -> MatrixResult<Self> {
        let sdk = matrix_sdk::Client::new(homeserver)
            .await
            .map_err(|e| MatrixError::Other(format!("matrix-sdk client build failed: {e}")))?;
        Ok(Self::from_sdk(sdk, as_token.into()))
    }

    /// Convenience constructor parsing `homeserver` from a string base URL
    /// (e.g. `http://127.0.0.1:8008`), so callers need not depend on `reqwest`.
    pub async fn from_homeserver_str(
        homeserver: &str,
        as_token: impl Into<String>,
    ) -> MatrixResult<Self> {
        let url = reqwest::Url::parse(homeserver).map_err(|e| {
            MatrixError::Other(format!("invalid homeserver URL {homeserver:?}: {e}"))
        })?;
        Self::new(url, as_token).await
    }

    /// Wrap an already-built matrix-sdk Client (used by tests / advanced callers).
    pub fn from_sdk(sdk: matrix_sdk::Client, as_token: String) -> Self {
        let txn_prefix = format!("mci-{}-{:x}", std::process::id(), now_nanos());
        Self {
            sdk,
            as_token,
            max_attempts: DEFAULT_MAX_ATTEMPTS,
            backoff_ms: DEFAULT_BACKOFF_MS,
            txn_seq: AtomicU64::new(0),
            txn_prefix,
        }
    }

    /// Override the retry budget (attempts clamped to >= 1) and backoff base.
    pub fn with_retry(mut self, max_attempts: u32, backoff_ms: u64) -> Self {
        self.max_attempts = max_attempts.max(1);
        self.backoff_ms = backoff_ms;
        self
    }

    /// The homeserver base URL this client targets.
    pub fn homeserver(&self) -> reqwest::Url {
        self.sdk.homeserver()
    }

    /// The shared `reqwest` handle from the matrix-sdk backbone.
    fn raw(&self) -> &reqwest::Client {
        self.sdk.http_client().raw()
    }

    /// Build an absolute homeserver URL from path segments (percent-encoded by
    /// `Url::path_segments_mut`, so room ids / event types / state keys are safe).
    fn url(&self, segments: &[&str]) -> MatrixResult<reqwest::Url> {
        let mut url = self.sdk.homeserver();
        {
            let mut segs = url.path_segments_mut().map_err(|_| {
                MatrixError::Other("homeserver URL is not a valid base for path join".to_string())
            })?;
            for s in segments {
                segs.push(s);
            }
        }
        Ok(url)
    }

    /// Next send `txnId` (unique per process + monotonic within it).
    fn next_txn(&self) -> String {
        let n = self.txn_seq.fetch_add(1, Ordering::SeqCst);
        format!("{}-{}", self.txn_prefix, n)
    }

    /// Execute a request with retry/backoff on transient failures. The closure
    /// rebuilds a fresh `RequestBuilder` for each attempt (builders are one-shot).
    async fn execute<F>(&self, build: F) -> MatrixResult<reqwest::Response>
    where
        F: Fn() -> reqwest::RequestBuilder,
    {
        let mut attempt: u32 = 0;
        loop {
            attempt += 1;
            match build().send().await {
                Ok(resp) => {
                    let code = resp.status().as_u16();
                    let retryable = code == 429 || resp.status().is_server_error();
                    if retryable && attempt < self.max_attempts {
                        let delay = backoff_delay(self.backoff_ms, attempt, Some(resp.headers()));
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                    return Ok(resp);
                }
                Err(err) => {
                    if attempt < self.max_attempts && is_transient(&err) {
                        let delay = backoff_delay(self.backoff_ms, attempt, None);
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                    return Err(MatrixError::Other(format!(
                        "homeserver request failed: {err}"
                    )));
                }
            }
        }
    }

    /// Execute and decode a JSON body; maps non-2xx to [`MatrixError`].
    async fn send_json<F>(&self, build: F) -> MatrixResult<Value>
    where
        F: Fn() -> reqwest::RequestBuilder,
    {
        let resp = self.execute(build).await?;
        let status = resp.status().as_u16();
        let text = resp
            .text()
            .await
            .map_err(|e| MatrixError::Other(format!("read homeserver response: {e}")))?;
        if (200..300).contains(&status) {
            if text.trim().is_empty() {
                return Ok(Value::Null);
            }
            serde_json::from_str(&text)
                .map_err(|e| MatrixError::Other(format!("malformed homeserver JSON: {e}")))
        } else {
            Err(http_error(status, text))
        }
    }

    /// Execute and read a raw byte body (media download); maps non-2xx.
    async fn send_bytes<F>(&self, build: F) -> MatrixResult<Vec<u8>>
    where
        F: Fn() -> reqwest::RequestBuilder,
    {
        let resp = self.execute(build).await?;
        let status = resp.status().as_u16();
        if (200..300).contains(&status) {
            resp.bytes()
                .await
                .map(|b| b.to_vec())
                .map_err(|e| MatrixError::Media(format!("read media bytes: {e}")))
        } else {
            let text = resp.text().await.unwrap_or_default();
            Err(http_error(status, text))
        }
    }
}

#[async_trait]
impl MatrixClient for LiveMatrixClient {
    async fn create_room(&self, req: &CreateRoomRequest) -> MatrixResult<String> {
        let body = serde_json::to_value(req)
            .map_err(|e| MatrixError::Other(format!("serialize createRoom: {e}")))?;
        let url = self.url(&["_matrix", "client", "v3", "createRoom"])?;
        // Created as the AS bot itself (no user_id override): the bot is the
        // room creator with power level 100 (E.2).
        let v = self
            .send_json(|| {
                self.raw()
                    .post(url.clone())
                    .bearer_auth(&self.as_token)
                    .json(&body)
            })
            .await?;
        v.get("room_id")
            .and_then(|r| r.as_str())
            .map(String::from)
            .ok_or_else(|| MatrixError::Other("createRoom response missing room_id".to_string()))
    }

    async fn register_user(&self, register: &GhostRegister) -> MatrixResult<()> {
        let body = serde_json::to_value(register)
            .map_err(|e| MatrixError::Other(format!("serialize register: {e}")))?;
        let url = self.url(&["_matrix", "client", "v3", "register"])?;
        match self
            .send_json(|| {
                self.raw()
                    .post(url.clone())
                    .bearer_auth(&self.as_token)
                    .json(&body)
            })
            .await
        {
            Ok(_) => Ok(()),
            // Already-provisioned ghost: registration is idempotent (ID-1).
            Err(MatrixError::Http {
                status: 400,
                ref body,
            }) if body.contains("M_USER_IN_USE") => Ok(()),
            Err(e) => Err(e),
        }
    }

    async fn set_display_name(&self, user_id: &str, display_name: &str) -> MatrixResult<()> {
        let url = self.url(&["_matrix", "client", "v3", "profile", user_id, "displayname"])?;
        let body = json!({ "displayname": display_name });
        self.send_json(|| {
            self.raw()
                .put(url.clone())
                .bearer_auth(&self.as_token)
                .query(&[("user_id", user_id)])
                .json(&body)
        })
        .await?;
        Ok(())
    }

    async fn set_avatar_url(&self, user_id: &str, mxc: &str) -> MatrixResult<()> {
        let url = self.url(&["_matrix", "client", "v3", "profile", user_id, "avatar_url"])?;
        let body = json!({ "avatar_url": mxc });
        self.send_json(|| {
            self.raw()
                .put(url.clone())
                .bearer_auth(&self.as_token)
                .query(&[("user_id", user_id)])
                .json(&body)
        })
        .await?;
        Ok(())
    }

    async fn invite(&self, room_id: &str, user_id: &str) -> MatrixResult<()> {
        let url = self.url(&["_matrix", "client", "v3", "rooms", room_id, "invite"])?;
        let body = json!({ "user_id": user_id });
        match self
            .send_json(|| {
                self.raw()
                    .post(url.clone())
                    .bearer_auth(&self.as_token)
                    .json(&body)
            })
            .await
        {
            Ok(_) => Ok(()),
            // 403 == already invited/joined: invite is idempotent (E.2 / G.1 4a).
            Err(MatrixError::Http { status: 403, .. }) => Ok(()),
            Err(e) => Err(e),
        }
    }

    async fn send_event(
        &self,
        room_id: &str,
        sender: &str,
        event_type: &str,
        content: &Value,
    ) -> MatrixResult<String> {
        let txn = self.next_txn();
        let url = self.url(&[
            "_matrix", "client", "v3", "rooms", room_id, "send", event_type, &txn,
        ])?;
        let body = content.clone();
        let v = self
            .send_json(|| {
                self.raw()
                    .put(url.clone())
                    .bearer_auth(&self.as_token)
                    .query(&[("user_id", sender)])
                    .json(&body)
            })
            .await?;
        event_id_from(&v)
    }

    async fn send_state_event(
        &self,
        room_id: &str,
        sender: &str,
        event_type: &str,
        state_key: &str,
        content: &Value,
    ) -> MatrixResult<String> {
        let mut segments = vec![
            "_matrix", "client", "v3", "rooms", room_id, "state", event_type,
        ];
        if !state_key.is_empty() {
            segments.push(state_key);
        }
        let url = self.url(&segments)?;
        let body = content.clone();
        let v = self
            .send_json(|| {
                self.raw()
                    .put(url.clone())
                    .bearer_auth(&self.as_token)
                    .query(&[("user_id", sender)])
                    .json(&body)
            })
            .await?;
        event_id_from(&v)
    }

    async fn get_display_name(&self, user_id: &str) -> MatrixResult<Option<String>> {
        let url = self.url(&["_matrix", "client", "v3", "profile", user_id, "displayname"])?;
        match self
            .send_json(|| self.raw().get(url.clone()).bearer_auth(&self.as_token))
            .await
        {
            Ok(v) => Ok(v
                .get("displayname")
                .and_then(|d| d.as_str())
                .map(String::from)),
            Err(MatrixError::NotFound(_)) => Ok(None),
            Err(e) => Err(e),
        }
    }

    async fn get_room_member_display_name(
        &self,
        room_id: &str,
        user_id: &str,
    ) -> MatrixResult<Option<String>> {
        let url = self.url(&[
            "_matrix",
            "client",
            "v3",
            "rooms",
            room_id,
            "state",
            "m.room.member",
            user_id,
        ])?;
        match self
            .send_json(|| self.raw().get(url.clone()).bearer_auth(&self.as_token))
            .await
        {
            Ok(v) => Ok(v
                .get("displayname")
                .and_then(|d| d.as_str())
                .map(String::from)),
            Err(MatrixError::NotFound(_)) => Ok(None),
            Err(e) => Err(e),
        }
    }

    async fn get_members(&self, room_id: &str) -> MatrixResult<Vec<MemberState>> {
        let url = self.url(&["_matrix", "client", "v3", "rooms", room_id, "members"])?;
        let v = self
            .send_json(|| self.raw().get(url.clone()).bearer_auth(&self.as_token))
            .await?;
        Ok(parse_members(&v))
    }

    async fn get_power_levels(&self, room_id: &str) -> MatrixResult<RoomPowerLevels> {
        // Empty state key → `.../state/m.room.power_levels` (no trailing segment).
        let url = self.url(&[
            "_matrix",
            "client",
            "v3",
            "rooms",
            room_id,
            "state",
            "m.room.power_levels",
        ])?;
        match self
            .send_json(|| self.raw().get(url.clone()).bearer_auth(&self.as_token))
            .await
        {
            Ok(v) => Ok(parse_power_levels(&v)),
            // No power-level state yet → every user is at the default (0).
            Err(MatrixError::NotFound(_)) => Ok(RoomPowerLevels::default()),
            Err(e) => Err(e),
        }
    }

    async fn upload_media(
        &self,
        sender: &str,
        mimetype: &str,
        bytes: &[u8],
    ) -> MatrixResult<String> {
        let url = self.url(&["_matrix", "client", "v1", "media", "upload"])?;
        let mime = mimetype.to_string();
        let payload = bytes.to_vec();
        let v = self
            .send_json(|| {
                self.raw()
                    .post(url.clone())
                    .bearer_auth(&self.as_token)
                    .query(&[("user_id", sender)])
                    .header(CONTENT_TYPE, mime.clone())
                    .body(payload.clone())
            })
            .await?;
        v.get("content_uri")
            .and_then(|c| c.as_str())
            .map(String::from)
            .ok_or_else(|| MatrixError::Media("upload response missing content_uri".to_string()))
    }

    async fn download_media(&self, mxc: &str) -> MatrixResult<Vec<u8>> {
        let parsed =
            parse_mxc(mxc).ok_or_else(|| MatrixError::Media(format!("invalid mxc uri: {mxc}")))?;
        let url = self.url(&[
            "_matrix",
            "client",
            "v1",
            "media",
            "download",
            &parsed.server_name,
            &parsed.media_id,
        ])?;
        self.send_bytes(|| self.raw().get(url.clone()).bearer_auth(&self.as_token))
            .await
    }
}

/// Extract `event_id` from a send/state response.
fn event_id_from(v: &Value) -> MatrixResult<String> {
    v.get("event_id")
        .and_then(|e| e.as_str())
        .map(String::from)
        .ok_or_else(|| MatrixError::Other("send response missing event_id".to_string()))
}

/// Map a non-2xx status + body to a [`MatrixError`] (404 → `NotFound`).
fn http_error(status: u16, body: String) -> MatrixError {
    if status == 404 {
        MatrixError::NotFound(body)
    } else {
        MatrixError::Http { status, body }
    }
}

/// Parse the `/_matrix/client/v3/rooms/{id}/members` `chunk` into [`MemberState`].
fn parse_members(v: &Value) -> Vec<MemberState> {
    let mut out = Vec::new();
    if let Some(chunk) = v.get("chunk").and_then(|c| c.as_array()) {
        for ev in chunk {
            let user_id = ev.get("state_key").and_then(|s| s.as_str()).unwrap_or("");
            if user_id.is_empty() {
                continue;
            }
            let membership = ev
                .get("content")
                .and_then(|c| c.get("membership"))
                .and_then(|m| m.as_str())
                .and_then(membership_from_str);
            if let Some(membership) = membership {
                out.push(MemberState {
                    user_id: user_id.to_string(),
                    membership,
                });
            }
        }
    }
    out
}

/// Map a Matrix membership string to [`Membership`] (unknown → `None`).
fn membership_from_str(s: &str) -> Option<Membership> {
    match s {
        "join" => Some(Membership::Join),
        "invite" => Some(Membership::Invite),
        "leave" => Some(Membership::Leave),
        "ban" => Some(Membership::Ban),
        _ => None,
    }
}

/// Is this reqwest error transient (worth a retry)?
fn is_transient(err: &reqwest::Error) -> bool {
    err.is_connect() || err.is_timeout() || err.is_request()
}

/// Exponential backoff (`base * 2^(attempt-1)`, capped), honouring `Retry-After`
/// (integer seconds) when present.
fn backoff_delay(base_ms: u64, attempt: u32, headers: Option<&HeaderMap>) -> Duration {
    if let Some(hs) = headers {
        if let Some(v) = hs.get(RETRY_AFTER).and_then(|v| v.to_str().ok()) {
            if let Ok(secs) = v.trim().parse::<u64>() {
                return Duration::from_millis((secs.saturating_mul(1000)).min(MAX_BACKOFF_MS));
            }
        }
    }
    let shift = (attempt - 1).min(5);
    let ms = base_ms.saturating_mul(1u64 << shift).min(MAX_BACKOFF_MS);
    Duration::from_millis(ms)
}

/// Wall-clock nanos since the epoch (0 if the clock predates it).
fn now_nanos() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::provisioning::{
        build_portal_creation_request, default_portal_config, PortalParams,
    };
    use crate::core::types::Platform;
    use axum::body::Bytes;
    use axum::extract::State;
    use axum::http::{Method, Uri};
    use axum::response::{IntoResponse, Response};
    use axum::routing::any;
    use axum::Router;
    use std::sync::atomic::AtomicU32;
    use std::sync::{Arc, Mutex};

    /// One captured request (for request-shaping assertions).
    #[derive(Debug, Clone)]
    struct Recorded {
        method: String,
        path: String,
        query: String,
        auth: Option<String>,
        content_type: Option<String>,
        body: Vec<u8>,
    }

    #[derive(Default)]
    struct StubInner {
        requests: Mutex<Vec<Recorded>>,
        /// Inject N leading 500s (retry test).
        fail_times: AtomicU32,
        /// Force every response to `(status, body)` while set (error-path tests).
        force: Mutex<Option<(u16, String)>>,
    }

    type Stub = Arc<StubInner>;

    fn stub() -> Stub {
        Arc::new(StubInner::default())
    }

    async fn handle(
        State(st): State<Stub>,
        method: Method,
        uri: Uri,
        headers: HeaderMap,
        body: Bytes,
    ) -> Response {
        st.requests.lock().unwrap().push(Recorded {
            method: method.to_string(),
            path: uri.path().to_string(),
            query: uri.query().unwrap_or("").to_string(),
            auth: headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .map(String::from),
            content_type: headers
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .map(String::from),
            body: body.to_vec(),
        });

        // Forced status/body (error-path tests) wins over routing.
        if let Some((status, text)) = st.force.lock().unwrap().clone() {
            let code = axum::http::StatusCode::from_u16(status).unwrap();
            return (
                code,
                [(axum::http::header::CONTENT_TYPE, "application/json")],
                text,
            )
                .into_response();
        }

        // Transient-failure injection (retry test).
        let remaining = st.fail_times.load(Ordering::SeqCst);
        if remaining > 0 {
            st.fail_times.fetch_sub(1, Ordering::SeqCst);
            return (
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(json!({ "errcode": "M_UNKNOWN" })),
            )
                .into_response();
        }

        let path = uri.path();
        let json_resp = |v: Value| (axum::http::StatusCode::OK, axum::Json(v)).into_response();
        if path.ends_with("/createRoom") {
            return json_resp(json!({ "room_id": "!new:localhost" }));
        }
        if path.ends_with("/register") {
            return json_resp(json!({ "user_id": "@wx_x:localhost" }));
        }
        if path.contains("/send/") || path.contains("/state/") {
            return json_resp(json!({ "event_id": "$evt:localhost" }));
        }
        if path.ends_with("/invite") {
            return json_resp(json!({}));
        }
        if path.ends_with("/displayname") && method == Method::GET {
            return json_resp(json!({ "displayname": "Alice" }));
        }
        if path.ends_with("/displayname") || path.ends_with("/avatar_url") {
            return json_resp(json!({}));
        }
        if path.ends_with("/members") {
            return json_resp(json!({
                "chunk": [
                    { "type": "m.room.member", "state_key": "@wx_a:localhost",
                      "content": { "membership": "join" } },
                    { "type": "m.room.member", "state_key": "@bot:localhost",
                      "content": { "membership": "invite" } },
                    { "type": "m.room.member", "state_key": "@wx_b:localhost",
                      "content": { "membership": "weird" } }
                ]
            }));
        }
        if path.ends_with("/media/upload") {
            return json_resp(json!({ "content_uri": "mxc://localhost/up1" }));
        }
        if path.contains("/media/download/") {
            return (axum::http::StatusCode::OK, "BINARY".as_bytes().to_vec()).into_response();
        }
        (
            axum::http::StatusCode::NOT_FOUND,
            axum::Json(json!({ "errcode": "M_UNRECOGNIZED" })),
        )
            .into_response()
    }

    /// Boot the stub homeserver on an ephemeral loopback port; return its base URL.
    async fn spawn(st: Stub) -> reqwest::Url {
        let app = Router::new().route("/{*rest}", any(handle)).with_state(st);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        reqwest::Url::parse(&format!("http://{addr}")).unwrap()
    }

    async fn client(st: Stub) -> LiveMatrixClient {
        let url = spawn(st).await;
        // Tiny backoff keeps retry tests fast; still exercises the retry loop.
        LiveMatrixClient::new(url, "AS_TOKEN")
            .await
            .unwrap()
            .with_retry(4, 1)
    }

    fn sample_portal() -> CreateRoomRequest {
        build_portal_creation_request(
            &PortalParams {
                platform: Platform::WechatPersonal,
                remote_conversation_id: "12345@chatroom".to_string(),
                conversation_name: "Friends".to_string(),
                is_group: true,
            },
            &default_portal_config(),
        )
    }

    // ---- pure helpers (no server) ----

    #[test]
    fn membership_from_str_maps_known_values() {
        assert_eq!(membership_from_str("join"), Some(Membership::Join));
        assert_eq!(membership_from_str("invite"), Some(Membership::Invite));
        assert_eq!(membership_from_str("leave"), Some(Membership::Leave));
        assert_eq!(membership_from_str("ban"), Some(Membership::Ban));
        assert_eq!(membership_from_str("knock"), None);
    }

    #[test]
    fn parse_members_skips_unknown_and_empty() {
        let v = json!({
            "chunk": [
                { "state_key": "@a:s", "content": { "membership": "join" } },
                { "state_key": "", "content": { "membership": "join" } },
                { "state_key": "@b:s", "content": { "membership": "nope" } },
                { "state_key": "@c:s", "content": { "membership": "ban" } }
            ]
        });
        let m = parse_members(&v);
        assert_eq!(m.len(), 2);
        assert_eq!(m[0].user_id, "@a:s");
        assert_eq!(m[0].membership, Membership::Join);
        assert_eq!(m[1].user_id, "@c:s");
        assert_eq!(m[1].membership, Membership::Ban);
    }

    #[test]
    fn backoff_is_exponential_and_capped() {
        assert_eq!(backoff_delay(100, 1, None), Duration::from_millis(100));
        assert_eq!(backoff_delay(100, 2, None), Duration::from_millis(200));
        assert_eq!(backoff_delay(100, 3, None), Duration::from_millis(400));
        // shift clamps at 5 → 100 * 32 = 3200; and the hard cap binds beyond.
        assert_eq!(
            backoff_delay(100_000, 9, None),
            Duration::from_millis(MAX_BACKOFF_MS)
        );
    }

    #[test]
    fn backoff_honours_retry_after_seconds() {
        let mut hs = HeaderMap::new();
        hs.insert(RETRY_AFTER, "2".parse().unwrap());
        assert_eq!(
            backoff_delay(100, 1, Some(&hs)),
            Duration::from_millis(2000)
        );
    }

    // ---- request-shaping against the stub homeserver ----

    #[tokio::test]
    async fn create_room_posts_as_token_and_returns_room_id() {
        let st = stub();
        let c = client(st.clone()).await;
        let room = c.create_room(&sample_portal()).await.unwrap();
        assert_eq!(room, "!new:localhost");

        let reqs = st.requests.lock().unwrap();
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0].method, "POST");
        assert_eq!(reqs[0].path, "/_matrix/client/v3/createRoom");
        assert_eq!(reqs[0].auth.as_deref(), Some("Bearer AS_TOKEN"));
        // No user_id override: the AS bot creates the room.
        assert!(!reqs[0].query.contains("user_id"));
        let body: Value = serde_json::from_slice(&reqs[0].body).unwrap();
        assert_eq!(body["preset"], "private_chat");
        assert_eq!(body["visibility"], "private");
    }

    #[tokio::test]
    async fn send_event_uses_user_id_override_and_put_txn() {
        let st = stub();
        let c = client(st.clone()).await;
        let eid = c
            .send_event(
                "!r:localhost",
                "@wx_bob:localhost",
                "m.room.message",
                &json!({"body":"hi"}),
            )
            .await
            .unwrap();
        assert_eq!(eid, "$evt:localhost");

        let reqs = st.requests.lock().unwrap();
        assert_eq!(reqs[0].method, "PUT");
        assert!(reqs[0].path.starts_with("/_matrix/client/v3/rooms/"));
        assert!(reqs[0].path.contains("/send/m.room.message/mci-"));
        assert!(reqs[0].query.contains("user_id=%40wx_bob%3Alocalhost"));
        assert_eq!(reqs[0].auth.as_deref(), Some("Bearer AS_TOKEN"));
    }

    #[tokio::test]
    async fn send_event_txn_ids_are_unique() {
        let st = stub();
        let c = client(st.clone()).await;
        c.send_event("!r:l", "@wx_a:l", "m.room.message", &json!({}))
            .await
            .unwrap();
        c.send_event("!r:l", "@wx_a:l", "m.room.message", &json!({}))
            .await
            .unwrap();
        let reqs = st.requests.lock().unwrap();
        assert_ne!(reqs[0].path, reqs[1].path); // distinct txnId segment
    }

    #[tokio::test]
    async fn send_state_event_omits_empty_state_key() {
        let st = stub();
        let c = client(st.clone()).await;
        c.send_state_event("!r:l", "@bot:l", "m.room.topic", "", &json!({"topic":"t"}))
            .await
            .unwrap();
        c.send_state_event(
            "!r:l",
            "@bot:l",
            "m.room.member",
            "@wx_a:l",
            &json!({"membership":"join"}),
        )
        .await
        .unwrap();
        let reqs = st.requests.lock().unwrap();
        assert!(reqs[0].path.ends_with("/state/m.room.topic"));
        assert!(reqs[1].path.contains("/state/m.room.member/"));
    }

    #[tokio::test]
    async fn set_display_name_puts_with_user_id_override() {
        let st = stub();
        let c = client(st.clone()).await;
        c.set_display_name("@wx_a:localhost", "Alice")
            .await
            .unwrap();
        let reqs = st.requests.lock().unwrap();
        assert_eq!(reqs[0].method, "PUT");
        // `@`/`:` are valid unencoded path chars (Url::path_segments_mut only
        // encodes what RFC 3986 requires); the query override IS percent-encoded.
        assert_eq!(
            reqs[0].path,
            "/_matrix/client/v3/profile/@wx_a:localhost/displayname"
        );
        assert!(reqs[0].query.contains("user_id=%40wx_a%3Alocalhost"));
        let body: Value = serde_json::from_slice(&reqs[0].body).unwrap();
        assert_eq!(body["displayname"], "Alice");
    }

    #[tokio::test]
    async fn register_user_sends_application_service_type() {
        let st = stub();
        let c = client(st.clone()).await;
        let reg = crate::core::provisioning::GhostRegister {
            register_type: "m.login.application_service".to_string(),
            username: "wx_abc".to_string(),
        };
        c.register_user(&reg).await.unwrap();
        let reqs = st.requests.lock().unwrap();
        assert_eq!(reqs[0].path, "/_matrix/client/v3/register");
        let body: Value = serde_json::from_slice(&reqs[0].body).unwrap();
        assert_eq!(body["type"], "m.login.application_service");
        assert_eq!(body["username"], "wx_abc");
    }

    #[tokio::test]
    async fn register_user_treats_in_use_as_success() {
        let st = stub();
        *st.force.lock().unwrap() = Some((
            400,
            r#"{"errcode":"M_USER_IN_USE","error":"taken"}"#.to_string(),
        ));
        let c = client(st.clone()).await;
        let reg = crate::core::provisioning::GhostRegister {
            register_type: "m.login.application_service".to_string(),
            username: "wx_abc".to_string(),
        };
        assert!(c.register_user(&reg).await.is_ok());
    }

    #[tokio::test]
    async fn invite_swallows_403_as_idempotent() {
        let st = stub();
        *st.force.lock().unwrap() = Some((403, r#"{"errcode":"M_FORBIDDEN"}"#.to_string()));
        let c = client(st.clone()).await;
        assert!(c.invite("!r:l", "@wx_a:l").await.is_ok());
    }

    #[tokio::test]
    async fn get_display_name_maps_404_to_none() {
        let st = stub();
        *st.force.lock().unwrap() = Some((404, r#"{"errcode":"M_NOT_FOUND"}"#.to_string()));
        let c = client(st).await;
        assert_eq!(c.get_display_name("@wx_a:l").await.unwrap(), None);
    }

    #[tokio::test]
    async fn get_members_parses_chunk() {
        let st = stub();
        let c = client(st).await;
        let m = c.get_members("!r:localhost").await.unwrap();
        assert_eq!(m.len(), 2); // the "weird" membership is skipped
        assert_eq!(m[0].user_id, "@wx_a:localhost");
        assert_eq!(m[0].membership, Membership::Join);
        assert_eq!(m[1].membership, Membership::Invite);
    }

    #[tokio::test]
    async fn upload_media_posts_bytes_with_content_type_and_user_id() {
        let st = stub();
        let c = client(st.clone()).await;
        let mxc = c
            .upload_media("@wx_a:localhost", "image/png", &[1, 2, 3, 4])
            .await
            .unwrap();
        assert_eq!(mxc, "mxc://localhost/up1");
        let reqs = st.requests.lock().unwrap();
        assert_eq!(reqs[0].method, "POST");
        assert_eq!(reqs[0].path, "/_matrix/client/v1/media/upload");
        assert!(reqs[0].query.contains("user_id=%40wx_a%3Alocalhost"));
        assert_eq!(reqs[0].content_type.as_deref(), Some("image/png"));
        assert_eq!(reqs[0].body, vec![1, 2, 3, 4]);
    }

    #[tokio::test]
    async fn download_media_parses_mxc_and_returns_bytes() {
        let st = stub();
        let c = client(st.clone()).await;
        let bytes = c.download_media("mxc://localhost/abc123").await.unwrap();
        assert_eq!(bytes, b"BINARY".to_vec());
        let reqs = st.requests.lock().unwrap();
        assert_eq!(reqs[0].method, "GET");
        assert_eq!(
            reqs[0].path,
            "/_matrix/client/v1/media/download/localhost/abc123"
        );
    }

    #[tokio::test]
    async fn download_media_rejects_invalid_mxc() {
        let st = stub();
        let c = client(st).await;
        let err = c.download_media("http://nope").await.unwrap_err();
        assert!(matches!(err, MatrixError::Media(_)));
    }

    #[tokio::test]
    async fn retries_transient_500_then_succeeds() {
        let st = stub();
        st.fail_times.store(2, Ordering::SeqCst); // two 500s, then 200
        let c = client(st.clone()).await;
        let room = c.create_room(&sample_portal()).await.unwrap();
        assert_eq!(room, "!new:localhost");
        // 2 failures + 1 success == 3 recorded requests.
        assert_eq!(st.requests.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn surfaces_http_error_after_exhausting_retries() {
        let st = stub();
        st.fail_times.store(99, Ordering::SeqCst); // always 500
        let c = client(st.clone()).await; // max_attempts = 4
        let err = c.create_room(&sample_portal()).await.unwrap_err();
        match err {
            MatrixError::Http { status, .. } => assert_eq!(status, 500),
            other => panic!("expected Http 500, got {other:?}"),
        }
        assert_eq!(st.requests.lock().unwrap().len(), 4);
    }
}
