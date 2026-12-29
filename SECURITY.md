# Security Policy

## Reporting a vulnerability
Please report security vulnerabilities **privately** - do NOT open a public issue.
Use GitHub's private vulnerability reporting (if enabled) or the maintainer's
contact. We will acknowledge within 5 business days and coordinate disclosure.

## Never paste secrets
When reporting issues or asking for help, **never** paste:
- `as_token` / `hs_token` or your `registration.yaml`
- any `*.env` contents, access tokens, or WeChat credentials / QR codes
Redact them first. The bridges log with token/secret redaction (docs/DESIGN.md I.3).

## Supported versions
See the release/versioning policy in docs/DESIGN.md K.1. Only the latest released
version of each bridge receives security fixes.

## personal-WeChat - ToS / ban risk
The personal-WeChat bridge uses an **unofficial** protocol. Running it may violate
Tencent's Terms of Service and can result in **account suspension or ban**. It is
**experimental** and gated behind `allow_personal_wechat` (**off by default**). Use
only in lab/test environments with **dedicated disposable accounts**, never a
primary account, and never treat it as production-ready (docs/DESIGN.md M.6, Part N).
