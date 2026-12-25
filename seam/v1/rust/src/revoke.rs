//! Which leases a revoke cuts (SEAM C5).
//!
//! A reference check like those in [`crate::meaning`]: every implementation
//! gives the same answer for the same input.

use crate::types::{Revoke, RevokeTarget, SessionLease};

/// Whether `revoke`, an entry in the provider's log, cuts `lease`.
///
/// A `lease` target cuts that lease and every lease whose parent it is,
/// always. An `agent` or `identity` target cuts the matching leases issued
/// before it was logged, so an agent that is granted again later keeps its new
/// lease when the relay host reads the log from the start. Order comes from
/// the log, never from a clock, which can go back: a lease says how far the
/// log had got (`revocation_seq`), and one that does not say is cut. A
/// `device` target names no lease; it ends that device's connections.
pub fn revoke_cuts(revoke: &Revoke, lease: &SessionLease) -> bool {
    let before = lease.revocation_seq.is_none_or(|seq| *seq < *revoke.seq);
    match &revoke.target {
        RevokeTarget::Lease { lease_id } => {
            lease.lease_id == *lease_id || lease.parent_lease_id.as_ref() == Some(lease_id)
        }
        RevokeTarget::Agent { agent } => before && lease.agent == *agent,
        RevokeTarget::Identity { identity } => before && lease.identities.0.contains(identity),
        RevokeTarget::Device { .. } => false,
    }
}
