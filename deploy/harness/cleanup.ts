/**
 * M5 live-smoke CLEANUP (plan Task 4 teardown). Best-effort admin-API removal of
 * the test ghosts / rooms / users recorded in state/created.json by smoke.ts.
 *
 * Usage: node deploy/harness/cleanup.ts [adminToken]
 *   - adminToken: arg, else $SYNAPSE_ADMIN_TOKEN, else deploy/harness/.admin-token.
 * Runs via Node TS type-stripping; never compiled.
 */
// @ts-nocheck -- harness runs under Node type-stripping; not part of any package build.
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Synapse } from "./lib/synapse.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const HS_URL = process.env.M5_HS_URL ?? "http://127.0.0.1:8008";

function token(): string | null {
  if (process.argv[2]) return process.argv[2].trim();
  if (process.env.SYNAPSE_ADMIN_TOKEN) return process.env.SYNAPSE_ADMIN_TOKEN.trim();
  const f = resolve(HERE, ".admin-token");
  if (existsSync(f)) return readFileSync(f, "utf8").trim();
  return null;
}

async function main(): Promise<void> {
  const stateFile = resolve(HERE, "state/created.json");
  if (!existsSync(stateFile)) {
    process.stdout.write("[cleanup] no state/created.json — nothing to do\n");
    return;
  }
  const created = JSON.parse(readFileSync(stateFile, "utf8"));
  const t = token();
  if (!t) {
    process.stdout.write("[cleanup] no admin token; residual test ids for MANUAL removal:\n");
    process.stdout.write(JSON.stringify(created, null, 2) + "\n");
    return;
  }
  const syn = new Synapse(HS_URL, t);

  for (const room of created.rooms ?? []) {
    const r = await syn.adminDeleteRoom(room);
    process.stdout.write(`[cleanup] delete room ${room} -> ${r.status}\n`);
  }
  // Ghosts (@wc_*/@dt_*) are intentionally LEFT ACTIVE. Their MXIDs are
  // deterministic, so a re-run reuses the same ghosts (no accumulation), and
  // Synapse will NOT re-register a deactivated user (M_USER_IN_USE without
  // reactivation) — deactivating them here would break the next run's ghost
  // provisioning. They are inert once the appservice registrations are removed.
  const ghosts = created.ghosts ?? [];
  if (ghosts.length > 0) {
    process.stdout.write(`[cleanup] leaving ${ghosts.length} ghost(s) active for re-run safety\n`);
  }
  for (const user of created.users ?? []) {
    const r = await syn.adminDeactivate(user);
    process.stdout.write(`[cleanup] deactivate user ${user} -> ${r.status}\n`);
  }
  // The AS bots (@matrix-china-{wecom,dingtalk}) are left in place: they are
  // re-provisioned idempotently on the next run and are harmless once the
  // appservice registrations are removed from homeserver.yaml.
  process.stdout.write("[cleanup] done\n");
}

main().catch((e) => {
  process.stdout.write(`[cleanup] error: ${String(e)}\n`);
  process.exit(1);
});
