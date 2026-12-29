# agent-wechat crate pins & upgrade procedure

> **Status: stub.** Populated at **M4** after the M4.0 feasibility spike
> (DESIGN.md D.3.1). The WeChat bridge consumes `agent-wechat` as **crates.io
> dependencies** (link-time), pinned **EXACT** (`=semver`).

## Pins (filled at M4)
| Crate | Exact version | Role | Notes |
|---|---|---|---|
| `matrix-sdk-appservice` | `=0.x.y` | Matrix AS framework | shape confirmed by M4.0 spike |
| `agent-wechat` / `wechat-hub` | `=x.y.z` | personal-WeChat protocol | embed vs daemon - DESIGN.md D.3.1 |

## Upgrade procedure
1. Bump the exact pin in `crates/wechat-bridge/Cargo.toml`.
2. `cargo update -p <crate> --precise <new>`; refresh `Cargo.lock`.
3. Run the **regression checklist** below; all AMSS fixtures must stay green.
4. Record the bump in `CHANGELOG.md` (semver per DESIGN.md K.1).

## Regression checklist
- [ ] `cargo test --locked` green (incl. AMSS conformance fixtures).
- [ ] `cargo clippy -- -D warnings` clean.
- [ ] `cargo-audit` / `cargo-deny` no high/critical advisories.
- [ ] Login/QR, inbound+outbound text, media, quote/reply, group mention-gating.
- [ ] Fail-closed behaviour on bad config (EX_CONFIG=78).
