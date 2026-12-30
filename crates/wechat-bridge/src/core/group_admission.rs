//! AMSS GA-* (+ QUOTE-4): the group admission gate.
//! Mirrors `packages/core/src/group-admission.ts`.

use super::types::GroupMode;

/// Inputs to the admission decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdmissionInput {
    pub is_group: bool,
    pub capabilities_group: bool,
    pub mode: GroupMode,
    pub mentions_self: bool,
    pub quote_to_self: bool,
}

/// The admission verdict: admitted, or denied with a machine reason.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Admission {
    Admit,
    Deny { reason: &'static str },
}

impl Admission {
    /// True when the message is admitted.
    pub fn admitted(&self) -> bool {
        matches!(self, Admission::Admit)
    }
}

/// The group admission gate (GA-1..4, QUOTE-4).
pub fn admit_group_message(inp: &AdmissionInput) -> Admission {
    if !inp.is_group {
        return Admission::Admit; // GA-3
    }
    if !inp.capabilities_group {
        return Admission::Deny {
            reason: "cap-group",
        }; // GA-4
    }
    if inp.mode == GroupMode::All {
        return Admission::Admit; // GA-1
    }
    if inp.mentions_self || inp.quote_to_self {
        return Admission::Admit; // GA-2 / QUOTE-4
    }
    Admission::Deny {
        reason: "not-mentioned",
    } // GA-2
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inp(
        is_group: bool,
        cap: bool,
        mode: GroupMode,
        mention: bool,
        quote: bool,
    ) -> AdmissionInput {
        AdmissionInput {
            is_group,
            capabilities_group: cap,
            mode,
            mentions_self: mention,
            quote_to_self: quote,
        }
    }

    #[test]
    fn dm_always_admits() {
        assert_eq!(
            admit_group_message(&inp(false, true, GroupMode::MentionOnly, false, false)),
            Admission::Admit
        );
    }

    #[test]
    fn group_gates() {
        assert_eq!(
            admit_group_message(&inp(true, false, GroupMode::All, false, false)),
            Admission::Deny {
                reason: "cap-group"
            }
        );
        assert_eq!(
            admit_group_message(&inp(true, true, GroupMode::MentionOnly, false, false)),
            Admission::Deny {
                reason: "not-mentioned"
            }
        );
        assert!(
            admit_group_message(&inp(true, true, GroupMode::MentionOnly, false, true)).admitted()
        );
    }
}
