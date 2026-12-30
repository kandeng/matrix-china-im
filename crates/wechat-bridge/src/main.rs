//! matrix-china-wechat — personal-WeChat Matrix bridge boot harness (M4, Part L).
//!
//! EXPERIMENTAL: personal WeChat has NO official API. It uses an unofficial
//! protocol whose live use risks a Terms-of-Service violation and a permanent
//! ACCOUNT BAN. It is therefore PERMANENTLY gated behind `allow_personal_wechat`
//! (default **off**); with the gate off this binary serves the appservice surface
//! and `/health` but attaches NO live WeChat backend (offline/synthetic only).
//! See SECURITY.md and docs/DESIGN.md Part D.3.1.
//!
//! Responsibilities:
//!   - `--generate-registration [path]` — mint `registration.yaml` (Part E) and exit.
//!   - Load [`BridgeConfig`] from the environment, FAILING CLOSED with `EX_CONFIG`
//!     (78, sysexits.h) on any missing/invalid config rather than booting a
//!     half-configured bridge.
//!   - Serve the axum appservice receiver
//!     (`PUT /_matrix/app/v1/transactions/{txnId}`, E.1 fallback since
//!     `matrix-sdk-appservice` is UNPUBLISHED) merged with `GET /health` (I.1).
//!
//! The Matrix→WeChat outbound direction is DISABLED in this build: with the gate
//! off there is no live backend to deliver to, so admitted outbound events are
//! counted and dropped by [`OfflineOutboundHandler`]. The WeChat→Matrix inbound
//! pipeline ([`matrix_china_wechat::adapter::pipeline::WechatAdapter`]) is
//! assembled and exercised end-to-end in the offline suite; a live backend would
//! drive it in a supervised runtime loop once the experimental gate is enabled.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};

use matrix_china_wechat::config::{BridgeConfig, DEFAULT_BIND_ADDR, EX_CONFIG};
use matrix_china_wechat::core::health::{compute_health, AdapterHealthInput, HealthInput};
use matrix_china_wechat::core::registration::{
    generate_registration, serialize_registration, GenerateRegistrationOptions,
};
use matrix_china_wechat::core::types::Platform;
use matrix_china_wechat::matrix::events::MatrixEvent;
use matrix_china_wechat::matrix::live_client::LiveMatrixClient;
use matrix_china_wechat::matrix::receiver::{router, OutboundHandler, Receiver, ReceiverConfig};
use matrix_china_wechat::persist::sqlite::SqliteMappingStore;
use matrix_china_wechat::persist::store::PortalRow;

/// `health_stall_threshold_ms` (I.1). Silence alone is never a stall; this only
/// escalates to `stalled` when the liveness probe is also failing.
const HEALTH_STALL_THRESHOLD_MS: i64 = 30_000;
/// Bound on the in-process `txnId` LRU (H.4).
const TXN_DEDUP_CAP: usize = 4096;

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();

    // `--generate-registration [path]` mints registration.yaml and exits 0.
    if args.first().map(String::as_str) == Some("--generate-registration") {
        let path = args
            .get(1)
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("registration.yaml"));
        return match write_registration(&path) {
            Ok(()) => ExitCode::SUCCESS,
            Err(err) => {
                eprintln!("error: {err}");
                ExitCode::from(EX_CONFIG as u8)
            }
        };
    }

    // Fail-closed config load: a bad/under-specified environment never boots.
    let cfg = match BridgeConfig::from_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("config error: {err}");
            eprintln!(
                "refusing to boot an under-configured bridge (fail-closed, EX_CONFIG={EX_CONFIG})."
            );
            eprintln!(
                "set WECHAT_HS_TOKEN and WECHAT_AS_TOKEN to match Synapse's registration.yaml."
            );
            return ExitCode::from(EX_CONFIG as u8);
        }
    };

    print_banner(&cfg);

    // Durable state dir + SQLite mapping store (Part H).
    if let Err(err) = std::fs::create_dir_all(&cfg.state_dir) {
        eprintln!(
            "failed to create state dir {}: {err}",
            cfg.state_dir.display()
        );
        return ExitCode::from(EX_CONFIG as u8);
    }
    let db_path = cfg.state_dir.join("bridge.sqlite");
    let store = match SqliteMappingStore::open(&db_path.to_string_lossy()) {
        Ok(store) => store,
        Err(err) => {
            eprintln!("failed to open {}: {err}", db_path.display());
            return ExitCode::from(EX_CONFIG as u8);
        }
    };

    // Appservice receiver (E.1) + /health (I.1), both state-erased to Router<()>.
    let receiver = Arc::new(Receiver::new(
        ReceiverConfig {
            hs_token: cfg.hs_token.clone(),
            platform: cfg.platform,
            homeserver: cfg.homeserver.clone(),
        },
        Box::new(store),
        TXN_DEDUP_CAP,
        Arc::new(OfflineOutboundHandler),
    ));
    let health_state = HealthState {
        platform: cfg.platform,
        allow_personal_wechat: cfg.allow_personal_wechat,
    };
    let app = router(receiver).merge(health_router(health_state));

    // M5 (Part L, D.3.1 option A): the live, Synapse-backed Matrix client is
    // constructed ONLY behind the EXPERIMENTAL personal-WeChat gate AND an
    // explicit `WECHAT_MATRIX_LIVE=1` opt-in. The default boot stays fully
    // offline (no homeserver calls); a live inbound loop would drive this client
    // once a supervised personal-WeChat backend is attached. Outbound
    // (Matrix->WeChat) remains disabled regardless.
    let _live_client = maybe_build_live_client(&cfg).await;

    let listener = match tokio::net::TcpListener::bind(&cfg.bind_addr).await {
        Ok(listener) => listener,
        Err(err) => {
            eprintln!("failed to bind {}: {err}", cfg.bind_addr);
            return ExitCode::from(EX_CONFIG as u8);
        }
    };
    eprintln!(
        "listening on {} (PUT /_matrix/app/v1/transactions/{{txnId}}, GET /health)",
        cfg.bind_addr
    );

    if let Err(err) = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
    {
        eprintln!("server error: {err}");
        return ExitCode::from(1);
    }
    eprintln!("shutting down.");
    ExitCode::SUCCESS
}

/// The EXPERIMENTAL ToS/ban warning + the resolved boot posture.
fn print_banner(cfg: &BridgeConfig) {
    eprintln!("matrix-china-wechat: personal-WeChat Matrix bridge (EXPERIMENTAL).");
    eprintln!(
        "  personal WeChat uses an UNOFFICIAL protocol; live use risks a ToS violation and ACCOUNT BAN."
    );
    if cfg.allow_personal_wechat {
        eprintln!(
            "  allow_personal_wechat = ON: a live backend MAY be attached (operator accepted the risk)."
        );
    } else {
        eprintln!(
            "  allow_personal_wechat = OFF (default): OFFLINE/synthetic only; NO live WeChat backend attached."
        );
    }
    eprintln!(
        "  AS id: {} | homeserver: {} | bind: {} | state: {}",
        cfg.as_id,
        cfg.homeserver,
        cfg.bind_addr,
        cfg.state_dir.display()
    );
}

/// Mint and write `registration.yaml` (Part E). Tokens are randomly generated;
/// the operator must reconcile them with Synapse (`WECHAT_AS_TOKEN`/`WECHAT_HS_TOKEN`).
fn write_registration(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let bind = std::env::var("WECHAT_BIND_ADDR").unwrap_or_else(|_| DEFAULT_BIND_ADDR.to_string());
    let reg = generate_registration(&GenerateRegistrationOptions {
        platform: Platform::WechatPersonal,
        url: format!("http://{bind}"),
        id: None,
        as_token: None,
        hs_token: None,
        rate_limited: None,
    });
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    std::fs::write(path, serialize_registration(&reg))?;
    println!("wrote appservice registration to {}", path.display());
    println!(
        "  id: {} | sender_localpart: {} | ghost namespace: {}",
        reg.id,
        reg.sender_localpart,
        reg.namespaces
            .users
            .first()
            .map(|n| n.regex.as_str())
            .unwrap_or("")
    );
    println!("  NOTE: as_token/hs_token were randomly minted; set WECHAT_AS_TOKEN/WECHAT_HS_TOKEN to match.");
    Ok(())
}

/// Build the live, Synapse-backed [`LiveMatrixClient`] ONLY when the EXPERIMENTAL
/// personal-WeChat gate is ON and the operator explicitly opted in with
/// `WECHAT_MATRIX_LIVE=1`. The base URL comes from `WECHAT_HOMESERVER_URL`
/// (default `http://127.0.0.1:8008`). Returns [`None`] (staying fully offline) in
/// every other case, and on any init error logs and continues offline rather than
/// aborting the AS receiver boot.
async fn maybe_build_live_client(cfg: &BridgeConfig) -> Option<Arc<LiveMatrixClient>> {
    if !cfg.allow_personal_wechat {
        return None;
    }
    let opted_in = std::env::var("WECHAT_MATRIX_LIVE")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    if !opted_in {
        eprintln!("  live Matrix client OFF (set WECHAT_MATRIX_LIVE=1 to enable; EXPERIMENTAL).");
        return None;
    }
    let base =
        std::env::var("WECHAT_HOMESERVER_URL").unwrap_or_else(|_| "http://127.0.0.1:8008".into());
    match LiveMatrixClient::from_homeserver_str(&base, cfg.as_token.clone()).await {
        Ok(client) => {
            eprintln!(
                "  live Matrix client ENABLED -> {base} (EXPERIMENTAL; outbound still disabled)."
            );
            Some(Arc::new(client))
        }
        Err(err) => {
            eprintln!("  live Matrix client init FAILED ({err}); continuing OFFLINE.");
            None
        }
    }
}

/// Outbound (Matrix→WeChat) is DISABLED: with `allow_personal_wechat` off there is
/// no live backend to deliver to, so admitted events are received and dropped here.
/// This keeps the AS receiver wired and honest without touching the network.
struct OfflineOutboundHandler;

impl OutboundHandler for OfflineOutboundHandler {
    fn handle(&self, _portal: &PortalRow, _event: &MatrixEvent) {
        // No-op: outbound bridging is gated off (no live personal-WeChat backend).
    }
}

/// Shared inputs for the `/health` snapshot.
#[derive(Clone)]
struct HealthState {
    platform: Platform,
    allow_personal_wechat: bool,
}

fn health_router(state: HealthState) -> Router {
    Router::new()
        .route("/health", get(health))
        .with_state(state)
}

/// `GET /health` (I.1). Reports the honest posture: with the experimental gate off
/// the WeChat adapter is intentionally NOT connected (→ `stalled`, 503), and
/// `synapse` stays false until a live homeserver ping succeeds. The HTTP status
/// mirrors `HealthReport::http_status` (200 ok / 503 degraded|stalled).
async fn health(State(state): State<HealthState>) -> Response {
    let input = HealthInput {
        synapse: false,
        ffmpeg: None,
        now_ms: now_ms(),
        stall_threshold_ms: HEALTH_STALL_THRESHOLD_MS,
        adapters: vec![(
            state.platform,
            AdapterHealthInput {
                connected: state.allow_personal_wechat,
                logged_out: Some(false),
                accounts: 0,
                last_error: if state.allow_personal_wechat {
                    None
                } else {
                    Some("personal-WeChat gated off (allow_personal_wechat=false)".to_string())
                },
                ..Default::default()
            },
        )],
    };
    let report = compute_health(&input);
    let status =
        StatusCode::from_u16(report.http_status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
    (status, Json(report)).into_response()
}

/// Wall-clock ms since the Unix epoch (0 if the clock is before the epoch).
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Resolve on Ctrl-C so the AS receiver drains in-flight requests before exit.
async fn shutdown_signal() {
    if let Err(err) = tokio::signal::ctrl_c().await {
        eprintln!("failed to install Ctrl-C handler: {err}");
    }
}
