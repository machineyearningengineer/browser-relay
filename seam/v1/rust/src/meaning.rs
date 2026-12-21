//! The meaning stage: checks that need the receiver's own state.
//!
//! These are reference checks for the fields the contract binds. Each side
//! keeps its own state (the operation it holds, the epoch, consumed IDs);
//! the checks run in the order written here, so every implementation
//! returns the same tag for the same input.

use crate::types::{AdapterEvidence, Approval, Capability, ConsequenceClass, Decision, ErrorTag};

/// Version and capability negotiation for an `auth` frame against the
/// `hello` that preceded it. Returns the capabilities both sides use.
///
/// The generation must match the relay host's exactly
/// (`meaning.version_mismatch`); there is no fallback. The used set is the
/// intersection of both lists, in the relay host's order, and must not be
/// empty (`meaning.no_common_capability`).
pub fn negotiate(
    host_generation: &str,
    host_capabilities: &[Capability],
    client_generation: &str,
    client_capabilities: &[Capability],
) -> Result<Vec<Capability>, ErrorTag> {
    if host_generation != client_generation {
        return Err(ErrorTag::MeaningVersionMismatch);
    }
    let common: Vec<Capability> = host_capabilities
        .iter()
        .filter(|c| client_capabilities.contains(c))
        .cloned()
        .collect();
    if common.is_empty() {
        return Err(ErrorTag::MeaningNoCommonCapability);
    }
    Ok(common)
}

/// The operation the relay host holds when a decision or approval arrives.
#[derive(Clone, Debug)]
pub struct Held<'a> {
    /// The operation's ID.
    pub operation_id: &'a str,
    /// Its origin.
    pub origin: &'a str,
    /// Its consequence class.
    pub class: ConsequenceClass,
    /// The current epoch.
    pub epoch: u64,
    /// The driver's current ticket, for operations that carry one.
    pub ticket: Option<&'a str>,
    /// The gate request the operation waits on, if any.
    pub request_id: Option<&'a str>,
    /// The decision that opened that gate, if any.
    pub decision_id: Option<&'a str>,
    /// Adapter evidence read immediately before dispatch, if any.
    pub evidence: Option<&'a AdapterEvidence>,
}

/// The receiver's clock and its record of single-use IDs.
#[derive(Clone, Debug)]
pub struct Clock<'a> {
    /// Unix milliseconds.
    pub now_ms: u64,
    /// Decision and approval IDs already used.
    pub consumed: &'a [&'a str],
}

/// Checks a verified decision against the held operation. Order: expired,
/// wrong operation (ID, origin, class), stale epoch, stale ticket, replay.
pub fn check_decision(d: &Decision, held: &Held<'_>, clock: &Clock<'_>) -> Result<(), ErrorTag> {
    if clock.now_ms >= *d.expires_at_ms {
        return Err(ErrorTag::MeaningExpired);
    }
    if *d.operation_id != held.operation_id || *d.origin != held.origin || d.class != held.class {
        return Err(ErrorTag::MeaningWrongOperation);
    }
    if *d.epoch != held.epoch {
        return Err(ErrorTag::MeaningStaleEpoch);
    }
    if d.ticket.as_ref().map(|t| t.as_str()) != held.ticket {
        return Err(ErrorTag::MeaningStaleTicket);
    }
    if clock.consumed.contains(&d.decision_id.as_str()) {
        return Err(ErrorTag::MeaningReplay);
    }
    Ok(())
}

/// Checks a verified approval against the held operation. Order: expired,
/// wrong operation (ID, origin, request, decision, adapter evidence), stale
/// epoch, stale ticket, replay.
pub fn check_approval(a: &Approval, held: &Held<'_>, clock: &Clock<'_>) -> Result<(), ErrorTag> {
    if clock.now_ms >= *a.expires_at_ms {
        return Err(ErrorTag::MeaningExpired);
    }
    if *a.operation_id != held.operation_id
        || *a.origin != held.origin
        || Some(a.request_id.as_str()) != held.request_id
        || Some(a.decision_id.as_str()) != held.decision_id
        || a.evidence.as_ref() != held.evidence
    {
        return Err(ErrorTag::MeaningWrongOperation);
    }
    if *a.epoch != held.epoch {
        return Err(ErrorTag::MeaningStaleEpoch);
    }
    if Some(a.ticket.as_str()) != held.ticket {
        return Err(ErrorTag::MeaningStaleTicket);
    }
    if clock.consumed.contains(&a.approval_id.as_str()) {
        return Err(ErrorTag::MeaningReplay);
    }
    Ok(())
}
