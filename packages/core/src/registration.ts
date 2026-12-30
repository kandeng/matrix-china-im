/**
 * Appservice registration helper (`--generate-registration`, DESIGN.md Part E).
 *
 * Pure logic: derives the exclusive/disjoint ghost namespace regex from the SAME
 * prefix table used by ids.ts (ID-1 — a ghost MXID MUST live in the bridge's
 * reserved namespace), mints tokens, and serializes the `registration.yaml`. The
 * runtime CLI (M5) prints this to stdout / writes it 0600 outside the repo.
 */
import { randomBytes } from "node:crypto";
import type { Platform } from "./types.js";
import { PLATFORM_PREFIX } from "./ids.js";

/** Human/AS label per platform (sender_localpart = `matrix-china-<label>`). */
const PLATFORM_LABEL: Record<Platform, string> = {
  wechat_personal: "wechat",
  wecom: "wecom",
  dingtalk: "dingtalk",
};

export interface RegistrationNamespace {
  exclusive: boolean;
  regex: string;
}

export interface AppserviceRegistration {
  id: string;
  as_token: string;
  hs_token: string;
  url: string;
  sender_localpart: string;
  rate_limited: boolean;
  namespaces: {
    users: RegistrationNamespace[];
    aliases: RegistrationNamespace[];
    rooms: RegistrationNamespace[];
  };
}

export interface GenerateRegistrationOptions {
  platform: Platform;
  /** Transaction endpoint Synapse pushes `PUT /transactions/{txnId}` to. */
  url: string;
  /** Override the auto-generated registration id. */
  id?: string | undefined;
  /** Inject tokens (tests); random 32-byte hex when omitted. */
  asToken?: string | undefined;
  hsToken?: string | undefined;
  /** Default false (appservices are not rate-limited). */
  rateLimited?: boolean | undefined;
}

export function platformLabel(platform: Platform): string {
  return PLATFORM_LABEL[platform];
}

/** AS bot localpart: `matrix-china-{wechat,wecom,dingtalk}` (Part E). */
export function senderLocalpart(platform: Platform): string {
  return `matrix-china-${PLATFORM_LABEL[platform]}`;
}

/** AS bot MXID: `@matrix-china-<label>:<homeserver>` (E.2 room creator, PL 100). */
export function asBotMxid(platform: Platform, homeserver: string): string {
  return `@${senderLocalpart(platform)}:${homeserver}`;
}

/**
 * ID-1: the reserved, exclusive ghost namespace regex. Derived from the actual
 * ghost localpart prefix so every `ghostMxid()` provably lands inside it.
 * Anchored form; the literal `_` delimiter keeps the three namespaces pairwise
 * disjoint (`@wx_.*` cannot match `@wc_…`).
 */
export function ghostNamespaceRegex(platform: Platform): string {
  return `@${PLATFORM_PREFIX[platform]}_.*`;
}

function mintToken(): string {
  return randomBytes(32).toString("hex");
}

/** Build the registration object for one bridge/appservice. */
export function generateRegistration(
  opts: GenerateRegistrationOptions,
): AppserviceRegistration {
  return {
    id: opts.id ?? `matrix-china-${PLATFORM_LABEL[opts.platform]}`,
    as_token: opts.asToken ?? mintToken(),
    hs_token: opts.hsToken ?? mintToken(),
    url: opts.url,
    sender_localpart: senderLocalpart(opts.platform),
    rate_limited: opts.rateLimited ?? false,
    namespaces: {
      // Portals carry no canonical alias (E.2) → empty aliases/rooms namespaces.
      users: [{ exclusive: true, regex: ghostNamespaceRegex(opts.platform) }],
      aliases: [],
      rooms: [],
    },
  };
}

function yamlString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Serialize to `registration.yaml` (minimal, dependency-free YAML). */
export function serializeRegistration(reg: AppserviceRegistration): string {
  const lines: string[] = [];
  lines.push(`id: ${reg.id}`);
  lines.push(`as_token: ${yamlString(reg.as_token)}`);
  lines.push(`hs_token: ${yamlString(reg.hs_token)}`);
  lines.push(`url: ${reg.url}`);
  lines.push(`sender_localpart: ${reg.sender_localpart}`);
  lines.push(`rate_limited: ${reg.rate_limited}`);
  lines.push("namespaces:");
  lines.push("  users:");
  for (const ns of reg.namespaces.users) {
    lines.push(`    - exclusive: ${ns.exclusive}`);
    lines.push(`      regex: ${yamlString(ns.regex)}`);
  }
  lines.push("  aliases: []");
  lines.push("  rooms: []");
  return lines.join("\n") + "\n";
}

/**
 * M.3 #1/#7: the three ghost namespaces MUST be pairwise disjoint and each
 * anchored/exclusive, so Synapse can reserve them without overlap. Returns true
 * when no platform's regex matches another platform's representative ghost id.
 */
export function namespacesAreDisjoint(platforms: Platform[]): boolean {
  const reps = platforms.map((p) => ({
    platform: p,
    regex: ghostNamespaceRegex(p),
    sample: `@${PLATFORM_PREFIX[p]}_sampleid:example.com`,
  }));
  for (const a of reps) {
    for (const b of reps) {
      if (a.platform === b.platform) continue;
      // A different platform's regex must NOT match this platform's ghost id.
      if (new RegExp(b.regex).test(a.sample)) return false;
    }
  }
  return true;
}
