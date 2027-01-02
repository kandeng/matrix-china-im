# Synapse registration

`registration-{wechat,wecom,dingtalk}.yaml` are **generated** by each bridge
(`--generate-registration`), are **0600**, and are **gitignored** (they contain
`as_token` / `hs_token`). Never commit them. Wire them into `homeserver.yaml`
per `homeserver.yaml.snippet`, then restart Synapse. See docs/specs/design01.md Part E.
