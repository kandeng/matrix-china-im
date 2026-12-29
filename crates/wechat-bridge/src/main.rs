//! matrix-china-wechat - personal-WeChat Matrix bridge.
//!
//! Skeleton only (M0). The real bridge lands in M4 per docs/DESIGN.md:
//!   - matrix-sdk-appservice transaction endpoint on 127.0.0.1:9001
//!   - agent-wechat backend (embed `wechat-hub`, or daemon fallback - M4.0 #10 / D.3.1)
//!   - the Rust projection of the shared core (portals, ghosts, mapping, dedup,
//!     outbox, media) asserting the SAME AMSS golden fixtures as the TS core.
//!
//! EXPERIMENTAL: personal-WeChat uses an unofficial protocol; see SECURITY.md.

fn main() {
    println!("matrix-china-wechat skeleton (M0) - not yet implemented");
    println!("AS id: matrix-china-wechat | ghost namespace: @wechat_* | port: 127.0.0.1:9001");
    println!("See docs/DESIGN.md Part L M4 for the implementation plan.");
}
