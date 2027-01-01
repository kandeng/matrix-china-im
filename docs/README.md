# docs/

| File | Purpose | Status |
|---|---|---|
| [`QUICK_START.md`](QUICK_START.md) | Install, configure, run, and verify the three bridges + the security policy (vuln reporting, never-paste-secrets, supported versions, personal-WeChat ToS/ban risk). | complete |
| [`DESIGN.md`](DESIGN.md) | The system design spec - architecture, adapter sourcing, Matrix core, deployment, DSH-Movie integration, licensing, milestones, verification. | authoritative |
| [`adapter-message-semantics.md`](adapter-message-semantics.md) | **AMSS** - normative adapter message-semantics rules (rule-ID families). | finalized |
| [`dsh-movie-contract.md`](dsh-movie-contract.md) | Consumer-side contract for DSH-Movie (m.notice-ignore, backfill non-actionable, auto-accept invites, portal-state hint). | finalized (M7) |
| [`deployment-ops.md`](deployment-ops.md) | Install runbook (user + system units), secrets/permissions, FFmpeg, safe stop, backup/restore/upgrade (SQLCipher caveat), log rotation, single-host loopback + Docker-deferred, full Synapse wiring, personal-WeChat opt-in (I.2-I.10) + the M6 operator sections (control-room authz, `/health`, `/metrics`, Prometheus scrape, structured logs). | complete (M8) + M6 operator control & observability |
| [`wechat-crates-pins.md`](wechat-crates-pins.md) | Exact `agent-wechat` crate pins + upgrade procedure + regression checklist (D.3.1) + the M6.0 metrics-serializer disposition. | M6 complete |
| [`extending.md`](extending.md) | Add a new IM platform: implement RemoteAdapter, reuse the core, reserve identities, add AMSS fixtures, wire deployment + smoke. | complete (M8) |
| [`smoke/`](smoke/) | Per-bridge live smoke-test checklists - operator manual-phase (functional + operational). | complete (M8) |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Developer build/test/verify conventions, prerequisites, supply-chain + design-authority rules. | complete |
| [`CHANGELOG.md`](CHANGELOG.md) | Release history (Keep-a-Changelog format). | living |
