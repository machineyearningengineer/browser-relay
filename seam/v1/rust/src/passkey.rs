//! The relay host's check of an agent-passkey approval (SEAM Passkeys and
//! WebAuthn).
//!
//! A reference check like those in [`crate::meaning`]: the host keeps this
//! state, and every implementation gives the same answer for the same input.

use serde_json::Value;

use crate::meaning::Clock;
use crate::types::{ApprovalOutcome, ErrorTag, PasskeyApproval, PasskeyCeremony};

/// The ceremony the relay host would sign now.
#[derive(Clone, Copy, Debug)]
pub struct HeldCeremony<'a> {
    /// The agent of the lease the ceremony names.
    pub agent: &'a str,
    /// The browser's open request, with the current epoch and browser run.
    pub ceremony: &'a PasskeyCeremony,
}

/// Checks a verified approval against the ceremony the relay host holds.
/// Order: expired, wrong operation (the agent or any part of the ceremony
/// but its epoch, or a yes without the verification the site requires), stale
/// epoch, replay.
///
/// The host runs it immediately before it signs. If it passes and the outcome
/// is `approved`, the host durably adds `approval_id` to `clock.consumed` and
/// reserves the next signature counter value in one write, then signs once.
/// An approval that fails is not used up.
pub fn check_passkey_approval(
    a: &PasskeyApproval,
    held: &HeldCeremony<'_>,
    clock: &Clock<'_>,
) -> Result<(), ErrorTag> {
    if clock.now_ms >= *a.expires_at_ms {
        return Err(ErrorTag::MeaningExpired);
    }
    let same_but_epoch = PasskeyCeremony {
        epoch: held.ceremony.epoch,
        ..a.ceremony.clone()
    };
    let unverified = a.outcome == ApprovalOutcome::Approved
        && *held.ceremony.verification_required
        && !*a.user_verified;
    if a.agent.as_str() != held.agent || same_but_epoch != *held.ceremony || unverified {
        return Err(ErrorTag::MeaningWrongOperation);
    }
    if a.ceremony.epoch != held.ceremony.epoch {
        return Err(ErrorTag::MeaningStaleEpoch);
    }
    if clock.consumed.contains(&a.approval_id.as_str()) {
        return Err(ErrorTag::MeaningReplay);
    }
    Ok(())
}

/// Whether a schema-valid ceremony's origin may use its RP ID: canonical,
/// its host is the RP ID or below it, and its scheme is `https`, or `http`
/// on `localhost`. The browser applies the whole WebAuthn rule first, public
/// suffixes included.
pub(crate) fn origin_in_rp(ceremony: &Value) -> bool {
    let (Some(origin), Some(rp_id)) = (ceremony["origin"].as_str(), ceremony["rp_id"].as_str())
    else {
        return false;
    };
    let Some((scheme, authority)) = origin.split_once("://") else {
        return false;
    };
    let host = authority.split(':').next().unwrap_or(authority);
    let below = |parent: &str| {
        host.strip_suffix(parent)
            .is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
    };
    crate::decode::canonical_origin(origin)
        && below(rp_id)
        && (scheme == "https" || below("localhost"))
}
