# docs/

| File | Purpose | Status |
|---|---|---|
| [`DESIGN.md`](DESIGN.md) | The system design spec - architecture, adapter sourcing, Matrix core, deployment, DSH-Movie integration, licensing, milestones, verification. | authoritative |
| [`adapter-message-semantics.md`](adapter-message-semantics.md) | **AMSS** - normative adapter message-semantics rules (rule-ID families). | stub - authored at M1 |
| [`dsh-movie-contract.md`](dsh-movie-contract.md) | Consumer-side contract for DSH-Movie (m.notice-ignore, backfill non-actionable, auto-accept invites, portal-state hint). | stub - M1 |
| [`deployment-ops.md`](deployment-ops.md) | systemd / secrets / FFmpeg / stop.sh / metrics / backup / log-rotation / multi-host (I.2-I.9). | stub - M8.1 |
| [`wechat-crates-pins.md`](wechat-crates-pins.md) | Exact `agent-wechat` crate pins + upgrade procedure + regression checklist (D.3.1). | stub - M4 |
| [`extending.md`](extending.md) | Add a new IM platform: implement RemoteAdapter, reuse the core, add AMSS fixtures (M8.1). | stub - M8.1 |
| [`smoke/`](smoke/) | Per-bridge live smoke-test checklists (M.2). | stub - M8.1 |
