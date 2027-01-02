# vendor/

MIT-derived transport source (see `UPSTREAM.md` for provenance + re-sync log).

- `openclaw-china/dingtalk/` - DingTalk transport KEEP-set (populated at M2).
- `openclaw-china/wecom/` - WeCom transport KEEP-set (populated at M3).

`agent-wechat` (personal-WeChat) is **not** vendored here - it is a crates.io
dependency of `crates/wechat-bridge` (link-time), pinned in
`docs/build/wechat-crates-pins.md`.

All copied files retain their original MIT copyright headers. Attribution:
`/THIRD_PARTY_NOTICES.txt`. Design authority: `docs/specs/design01.md` Part D + Part K.
