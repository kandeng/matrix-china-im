/**
 * @matrix-china-im/dingtalk - DingTalk bridge.
 * Skeleton only (M0). M2 implements the RemoteAdapter against docs/DESIGN.md D.1,
 * vendoring the MIT DingTalk transport from vendor/openclaw-china/dingtalk/.
 * Stream mode = outbound-connected (no public webhook).
 * AS id: matrix-china-dingtalk | ghost namespace: @dingtalk_* | port: 127.0.0.1:9003.
 */
export const ADAPTER = {
  platform: "dingtalk",
  asId: "matrix-china-dingtalk",
  ghostNamespace: "@dingtalk_",
  port: 9003,
} as const;
