<!-- Thanks for contributing to matrix-china-im! Fill this in and tick the boxes. -->

## What does this PR do?
<!-- One-paragraph summary: which surface (wechat / wecom / dingtalk / core / deploy / docs) and why. -->

## Checklist
- [ ] `pnpm -r typecheck`, `pnpm -r build`, `pnpm -r test` pass locally (or explain why not run).
- [ ] `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test` pass (if touching `crates/`).
- [ ] AMSS golden conformance fixtures stay green in **both** languages (`vitest` + `cargo test`) -
      see `docs/specs/adapter-message-semantics.md`. If message semantics changed, the AMSS rule IDs and
      fixtures were updated in the same PR.
- [ ] Lockfile policy respected: while M0 (no committed lockfiles) CI installs with
      `--no-frozen-lockfile`; from M1 lockfiles are committed and CI uses `--frozen-lockfile` /
      `--locked`. Do not hand-edit lockfiles - regenerate them.
- [ ] No secrets committed: `*.env`, `registration.yaml`, `*.sqlite3`, `as_token`/`hs_token` are
      gitignored; never paste them into issues, PRs, or logs.
- [ ] Vendored code (`vendor/openclaw-china/**`): MIT headers + `vendor/NOTICE` +
      `vendor/UPSTREAM.md` re-sync log updated if the vendored source changed.
- [ ] Docs updated where behaviour changed: `docs/specs/design01.md` (system design),
      `docs/specs/dsh-movie-contract.md` (consumer contract), `docs/operation/deployment-ops.md` (ops),
      `docs/CHANGELOG.md`.
- [ ] Personal-WeChat (`crates/wechat-bridge`) changes keep the EXPERIMENTAL framing and the
      WeChat-ToS / account-ban warning (see the Security section of `docs/usage.md`).

## How was it verified?
<!-- Commands run, fixtures added, synthetic-account smoke, etc. Live-IM testing is NOT required
     for merge; offline/synthetic verification is (design01.md Part M). -->

## Screenshots / logs (optional)
<!-- Redact tokens before pasting. -->
