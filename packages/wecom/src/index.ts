/**
 * @matrix-china-im/wecom - WeCom bridge.
 * Skeleton only (M0). M3 implements the RemoteAdapter against docs/DESIGN.md D.2,
 * vendoring the MIT WeCom transport from vendor/openclaw-china/wecom/.
 * AS id: matrix-china-wecom | ghost namespace: @wecom_* | port: 127.0.0.1:9002.
 */
export const ADAPTER = {
  platform: "wecom",
  asId: "matrix-china-wecom",
  ghostNamespace: "@wecom_",
  port: 9002,
} as const;
