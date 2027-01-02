# Contributing

## Prerequisites
- Node.js >= 20 + pnpm >= 9 (`corepack enable`)
- Rust stable toolchain (rustup) + `cargo`
- **FFmpeg** - required by BOTH the TS and Rust test jobs (media transcode
  conformance fixtures). On Ubuntu: `sudo apt-get install -y ffmpeg`.
- Optional: `cargo-audit`, `cargo-deny`, `git-lfs` (only if large fixtures).

## Setup
```bash
pnpm install --frozen-lockfile
cargo fetch --locked
```

## Build / test / verify
```bash
pnpm -r typecheck && pnpm -r build && pnpm -r test
cargo test --locked && cargo clippy -- -D warnings
```
Conformance fixtures (docs/specs/design01.md M.1) are asserted by BOTH vitest (TS) and
cargo test (Rust) against the AMSS rule IDs.

## Supply chain
- Lockfiles (`pnpm-lock.yaml`, `Cargo.lock`) are committed; CI builds
  `--frozen-lockfile` / `--locked` (docs/specs/design01.md M.4).
- CI runs `pnpm audit` + `cargo-audit` / `cargo-deny`; high/critical advisories
  fail the build.

## Design authority
The system design spec is `docs/specs/design01.md`. Keep it in sync with any architectural
change - update it in the same PR.

## License
By contributing you agree your contributions are MIT-licensed (LICENSE).
