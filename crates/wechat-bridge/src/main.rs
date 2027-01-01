//! matrix-china-wechat — personal-WeChat Matrix bridge boot harness (M4, Part L).
//!
//! EXPERIMENTAL: personal WeChat has NO official API. It uses an unofficial
//! protocol whose live use risks a Terms-of-Service violation and a permanent
//! ACCOUNT BAN. It is therefore PERMANENTLY gated behind `allow_personal_wechat`
//! (default **off**); with the gate off this binary serves the appservice surface
//! and `/health` but attaches NO live WeChat backend (offline/synthetic only).
//! See docs/QUICK_START.md (Security) and docs/DESIGN.md Part D.3.1.
//!
//! Responsibilities:
//!   - `--generate-registration [path]` — mint `registration.yaml` (Part E) and exit.
//!   - Load [`BridgeConfig`] from the environment, FAILING CLOSED with `EX_CONFIG`
//!     (78, sysexits.h) on any missing/invalid config rather than booting a
//!     half-configured bridge.
//!   - Serve the axum appservice receiver
//!     (`PUT /_matrix/app/v1/transactions/{txnId}`, E.1 fallback since
//!     `matrix-sdk-appservice` is UNPUBLISHED) with the M6 operator routes
//!     `GET /health` (I.1) and, when Prometheus is enabled, `GET /metrics`
//!     (I.6 Tier-2) on the SAME loopback listener.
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

use matrix_china_wechat::config::{BridgeConfig, DEFAULT_BIND_ADDR, EX_CONFIG};
use matrix_china_wechat::core::health::{compute_health, AdapterHealthInput, HealthInput};
use matrix_china_wechat::core::metrics::BridgeMetrics;
use matrix_china_wechat::core::operator_config::load_operator_config_from_env;
use matrix_china_wechat::core::pid_file::acquire_pid_file;
use matrix_china_wechat::core::registration::{
    generate_registration, platform_label, serialize_registration, GenerateRegistrationOptions,
};
use matrix_china_wechat::core::types::Platform;
use matrix_china_wechat::matrix::events::MatrixEvent;
use matrix_china_wechat::matrix::live_client::LiveMatrixClient;
use matrix_china_wechat::matrix::receiver::{
    router, ControlRoomSink, OutboundHandler, Receiver, ReceiverConfig,
};
use matrix_china_wechat::persist::sqlite::SqliteMappingStore;
use matrix_china_wechat::persist::store::PortalRow;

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

    // M6 operator posture (I.1 / I.6 / I.11): control-room authz, the Prometheus
    // `/metrics` toggle, and the `/health` stall threshold — all from the shared,
    // cross-bridge env loader (mirrors `packages/core/src/operator-config.ts`).
    let operator = load_operator_config_from_env();

    // I.6 metrics facade: bind the platform label and seed the connected gauge to
    // the honest offline posture (connected only when the experimental gate is on).
    let mut metrics = BridgeMetrics::bridge(platform_label(cfg.platform));
    metrics.set_connected(cfg.allow_personal_wechat);

    // Appservice receiver (E.1) merged with the M6 operator routes `GET /health`
    // (I.1) and `GET /metrics` (I.6 Tier-2), all on the SAME loopback listener.
    let platform = cfg.platform;
    let allow_personal_wechat = cfg.allow_personal_wechat;
    let stall_threshold_ms = operator.health_stall_threshold_ms;
    let receiver = Receiver::new(
        ReceiverConfig {
            hs_token: cfg.hs_token.clone(),
            platform: cfg.platform,
            homeserver: cfg.homeserver.clone(),
        },
        Box::new(store),
        TXN_DEDUP_CAP,
        Arc::new(OfflineOutboundHandler),
    )
    .with_health(move || {
        compute_health(&HealthInput {
            // `synapse` stays false until a live homeserver ping succeeds; with the
            // gate off the adapter is intentionally NOT connected (→ `stalled`, 503).
            synapse: false,
            ffmpeg: None,
            now_ms: now_ms(),
            stall_threshold_ms,
            adapters: vec![(
                platform,
                AdapterHealthInput {
                    connected: allow_personal_wechat,
                    logged_out: Some(false),
                    accounts: 0,
                    last_error: if allow_personal_wechat {
                        None
                    } else {
                        Some("personal-WeChat gated off (allow_personal_wechat=false)".to_string())
                    },
                    ..Default::default()
                },
            )],
        })
    });

    // I.6 Tier-2: attach the Prometheus `/metrics` provider only when enabled.
    let receiver = if operator.metrics_prometheus_enabled {
        receiver.with_metrics(move || metrics.serialize())
    } else {
        receiver
    };

    // I.11/G.3: honor configured control rooms. With the experimental gate off
    // there is no live Matrix client to read power levels or send notices, so the
    // offline sink logs command attempts without executing them (honest stub).
    let receiver = if operator.authz.control_room_ids.is_empty() {
        Arc::new(receiver)
    } else {
        eprintln!(
            "  control rooms configured ({}): commands are logged offline (no live backend to dispatch).",
            operator.authz.control_room_ids.len()
        );
        Arc::new(receiver.with_control_room(Arc::new(OfflineControlRoomSink {
            rooms: operator.authz.control_room_ids.clone(),
        })))
    };

    let app = router(receiver);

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
        "listening on {} (PUT /_matrix/app/v1/transactions/{{txnId}}, GET /health{})",
        cfg.bind_addr,
        if operator.metrics_prometheus_enabled {
            ", GET /metrics"
        } else {
            ""
        }
    );

    // I.5 PID file: acquired only AFTER the listener bind succeeds, so a bridge
    // that never came up never claims the identity anchor. Degrade-safe (an unset
    // XDG_RUNTIME_DIR or a live foreign holder just logs; boot continues).
    let pid_handle = acquire_pid_file(
        "wechat-bridge",
        std::process::id(),
        Some(&|m: &str| eprintln!("{m}")),
    );

    if let Err(err) = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
    {
        eprintln!("server error: {err}");
        return ExitCode::from(1);
    }
    if let Some(handle) = pid_handle {
        handle.release();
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

/// The offline control-room sink (I.11/G.3). With the experimental personal-WeChat
/// gate off there is no live Matrix client to read power levels or send `m.notice`
/// replies, so this honest stub recognizes the configured control rooms and logs
/// each command attempt WITHOUT executing it (mirroring [`OfflineOutboundHandler`]).
struct OfflineControlRoomSink {
    rooms: Vec<String>,
}

impl ControlRoomSink for OfflineControlRoomSink {
    fn is_control_room(&self, room_id: &str) -> bool {
        self.rooms.iter().any(|r| r == room_id)
    }
    fn submit(&self, event: &MatrixEvent) {
        eprintln!(
            "control-room command (offline, not dispatched): room={} sender={} body={:?}",
            event.room_id,
            event.sender,
            event.body().unwrap_or("")
        );
    }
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
