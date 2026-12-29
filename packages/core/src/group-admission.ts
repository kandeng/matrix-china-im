/**
 * AMSS GA-* (+ QUOTE-4): the group admission gate.
 */
import type { GroupMode } from "./types.js";

export interface AdmissionInput {
  isGroup: boolean;
  capabilitiesGroup: boolean;
  mode: GroupMode;
  mentionsSelf: boolean;
  quoteToSelf: boolean;
}

export type Admission = { admit: true } | { admit: false; reason: string };

export function admitGroupMessage(inp: AdmissionInput): Admission {
  if (!inp.isGroup) return { admit: true }; // GA-3
  if (!inp.capabilitiesGroup) return { admit: false, reason: "cap-group" }; // GA-4
  if (inp.mode === "all") return { admit: true }; // GA-1
  if (inp.mentionsSelf || inp.quoteToSelf) return { admit: true }; // GA-2 / QUOTE-4
  return { admit: false, reason: "not-mentioned" }; // GA-2
}
