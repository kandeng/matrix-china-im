/**
 * Appservice registration helper (`--generate-registration`, design.md Part E).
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

/**
 * M6/I.11: the control room is a dedicated, invite-only room owned by the AS bot.
 * Its alias localpart is deterministic per platform so the bridge can (re)create
 * and find the same room across restarts.
 */
export function controlRoomAliasLocalpart(platform: Platform): string {
  return `matrix-china-${PLATFORM_LABEL[platform]}-control`;
}

/** The canonical control-room alias: `#matrix-china-<label>-control:<homeserver>`. */
export function controlRoomAlias(platform: Platform, homeserver: string): string {
  return `#${controlRoomAliasLocalpart(platform)}:${homeserver}`;
}

/**
 * M6/I.11: the reserved, exclusive control-room ALIAS namespace regex. Reserving
 * it is what makes Synapse push events in the AS-bot-owned control room to the
 * bridge — a `users`-only namespace would NOT deliver an operator's `!status`.
 * The `-control` suffix keeps the three alias namespaces pairwise disjoint.
 */
export function controlRoomAliasNamespaceRegex(platform: Platform): string {
  return `#${controlRoomAliasLocalpart(platform)}.*`;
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
      // Portals carry no canonical alias (E.2). The control room DOES (M6/I.11):
      // reserving its alias namespace is what makes Synapse deliver operator
      // `!`-commands to the bridge. Rooms namespace stays empty (room ids are
      // discovered via the alias, not reserved).
      users: [{ exclusive: true, regex: ghostNamespaceRegex(opts.platform) }],
      aliases: [{ exclusive: true, regex: controlRoomAliasNamespaceRegex(opts.platform) }],
      rooms: [],
    },
  };
}

function yamlString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Append a `namespaces.<key>` block: `[]` when empty, else the item list. */
function pushNamespaceBlock(
  lines: string[],
  key: string,
  list: RegistrationNamespace[],
): void {
  if (list.length === 0) {
    lines.push(`  ${key}: []`);
    return;
  }
  lines.push(`  ${key}:`);
  for (const ns of list) {
    lines.push(`    - exclusive: ${ns.exclusive}`);
    lines.push(`      regex: ${yamlString(ns.regex)}`);
  }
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
  pushNamespaceBlock(lines, "users", reg.namespaces.users);
  pushNamespaceBlock(lines, "aliases", reg.namespaces.aliases);
  pushNamespaceBlock(lines, "rooms", reg.namespaces.rooms);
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

/**
 * M6/I.11: the three control-room ALIAS namespaces MUST also be pairwise disjoint
 * and exclusive, so Synapse reserves each bridge's control alias without overlap.
 * Returns true when no platform's alias regex matches another's control alias.
 */
export function aliasNamespacesAreDisjoint(platforms: Platform[]): boolean {
  const reps = platforms.map((p) => ({
    platform: p,
    regex: controlRoomAliasNamespaceRegex(p),
    sample: controlRoomAlias(p, "example.com"),
  }));
  for (const a of reps) {
    for (const b of reps) {
      if (a.platform === b.platform) continue;
      if (new RegExp(b.regex).test(a.sample)) return false;
    }
  }
  return true;
}
