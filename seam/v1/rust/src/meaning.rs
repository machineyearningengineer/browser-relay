//! The meaning stage: checks that need the receiver's own state.
//!
//! These are reference checks for the fields the contract binds. Each side
//! keeps its own state (the operation it holds, the epoch, consumed IDs);
//! the checks run in the order written here, so every implementation
//! returns the same tag for the same input.

use crate::types::{
    ActionOp, AdapterEvidence, Approval, Capability, ConsequenceClass, Decision, DenyReason,
    Descriptor, DispatchAck, ErrorTag, Heartbeat, LeaseRefusal, LeaseReply, LeaseRequest, Member,
    Receipt, Revoke, Scope, SyncFrame, SyncOutcome, SyncReply,
};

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

/// [`negotiate`] for a connection that needs one capability: the provider
/// channel needs `seam.provider` and pairing needs `seam.pairing`. Without
/// it in common the result is `meaning.no_common_capability`.
pub fn negotiate_for(
    required: &str,
    host_generation: &str,
    host_capabilities: &[Capability],
    client_generation: &str,
    client_capabilities: &[Capability],
) -> Result<Vec<Capability>, ErrorTag> {
    let common = negotiate(
        host_generation,
        host_capabilities,
        client_generation,
        client_capabilities,
    )?;
    if !common.iter().any(|c| c.as_str() == required) {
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
    /// For a page request: the first epoch since which nothing has voided
    /// answers about it. It moves up when another agent or a person takes
    /// control and when the lease is revoked, not when the agent only
    /// disconnects. `None` for an action, which is void in any other epoch.
    pub driver_since: Option<u64>,
    /// The driver's current ticket, for operations that carry one. For a page
    /// request or a read, the ticket its descriptor carried.
    pub ticket: Option<&'a str>,
    /// The gate request the operation waits on, if any.
    pub request_id: Option<&'a str>,
    /// The decision that opened that gate, if any.
    pub decision_id: Option<&'a str>,
    /// Adapter evidence read immediately before dispatch, if any.
    pub evidence: Option<&'a AdapterEvidence>,
}

impl Held<'_> {
    fn stale(&self, epoch: u64) -> bool {
        match self.driver_since {
            Some(since) => epoch < since || epoch > self.epoch,
            None => epoch != self.epoch,
        }
    }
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
    if held.stale(*d.epoch) {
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
    if held.stale(*a.epoch) {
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

/// The dispatch intent the relay host sent and is waiting on.
#[derive(Clone, Debug)]
pub struct Intent<'a> {
    /// The operation's ID.
    pub operation_id: &'a str,
    /// The epoch the intent carried.
    pub epoch: u64,
    /// The adapter evidence the intent carried.
    pub evidence: &'a AdapterEvidence,
}

/// The relay host's check of a verified `dispatch_ack` against the intent
/// it sent. Order: expired, wrong operation (ID, evidence), stale epoch.
/// Only an ack that passes and says `reserved` lets the operation dispatch.
pub fn check_dispatch_ack(
    ack: &DispatchAck,
    intent: &Intent<'_>,
    now_ms: u64,
) -> Result<(), ErrorTag> {
    if now_ms >= *ack.expires_at_ms {
        return Err(ErrorTag::MeaningExpired);
    }
    if *ack.operation_id != intent.operation_id || ack.evidence != *intent.evidence {
        return Err(ErrorTag::MeaningWrongOperation);
    }
    if *ack.epoch != intent.epoch {
        return Err(ErrorTag::MeaningStaleEpoch);
    }
    Ok(())
}

/// Where the relay host is in the provider's revocation log. `applied` is
/// the last entry it applied; `head` the highest entry the provider has
/// named, in `welcome`, a heartbeat, a revoke or a `revocations` answer.
/// The relay host is synced, and may admit operations, only while
/// `applied == head`; otherwise it asks for the entries after `applied`
/// with `revocation_sync`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RevocationLog {
    /// The last entry applied.
    pub applied: u64,
    /// The highest entry the provider has named.
    pub head: u64,
}

impl RevocationLog {
    /// Every entry the provider has named is applied.
    pub fn synced(&self) -> bool {
        self.applied == self.head
    }

    /// The position after a provider message named `seq`: `head` only
    /// ever rises. A relay host records this even when it refuses the
    /// message with `meaning.sequence_gap`.
    pub fn named(self, seq: u64) -> Self {
        Self {
            applied: self.applied,
            head: self.head.max(seq),
        }
    }
}

/// The relay host's check of the revocation position in a verified
/// `welcome` against the position it kept from earlier connections
/// (`{0, 0}` the first time): below `head` is `meaning.stale_sequence`,
/// since the log never shrinks, and closes the connection. Otherwise it
/// returns the new position, which is not synced if the provider's log
/// moved on while the channel was down.
pub fn check_welcome(revocation_seq: u64, log: RevocationLog) -> Result<RevocationLog, ErrorTag> {
    if revocation_seq < log.head {
        return Err(ErrorTag::MeaningStaleSequence);
    }
    Ok(log.named(revocation_seq))
}

/// The relay host's state for one provider channel.
#[derive(Clone, Debug)]
pub struct Channel<'a> {
    /// The channel ID from `welcome`.
    pub channel_id: &'a str,
    /// The last heartbeat sequence number accepted on this channel, 0 before
    /// the first.
    pub heartbeat_seq: u64,
    /// The relay host's position in the revocation log.
    pub log: RevocationLog,
}

/// The relay host's check of a verified heartbeat. Order: wrong channel,
/// a sequence number not above the last (`meaning.stale_sequence`), a
/// revocation log position behind the highest the provider has named
/// (`meaning.stale_sequence`: the log never shrinks), and an entry the
/// relay host has not applied (`meaning.sequence_gap`: it raises `head`
/// to the heartbeat's position and syncs). A rejected heartbeat does not
/// count as liveness.
pub fn check_heartbeat(hb: &Heartbeat, channel: &Channel<'_>) -> Result<(), ErrorTag> {
    if *hb.channel_id != channel.channel_id {
        return Err(ErrorTag::MeaningWrongChannel);
    }
    if *hb.seq <= channel.heartbeat_seq {
        return Err(ErrorTag::MeaningStaleSequence);
    }
    if *hb.revocation_seq < channel.log.head {
        return Err(ErrorTag::MeaningStaleSequence);
    }
    if *hb.revocation_seq > channel.log.applied {
        return Err(ErrorTag::MeaningSequenceGap);
    }
    Ok(())
}

/// The relay host's check of a verified revoke against the last entry it
/// applied: entries apply one at a time, in order. An entry already
/// applied is `meaning.stale_sequence`; a skipped one is
/// `meaning.sequence_gap`, after which the relay host raises `head` to
/// the revoke's sequence number and syncs.
pub fn check_revoke(revoke: &Revoke, last_seq: u64) -> Result<(), ErrorTag> {
    if *revoke.seq <= last_seq {
        return Err(ErrorTag::MeaningStaleSequence);
    }
    if *revoke.seq != last_seq + 1 {
        return Err(ErrorTag::MeaningSequenceGap);
    }
    Ok(())
}

/// The relay host's check of a `revocations` answer, one page of at most
/// 256 entries in order with no gaps between them. A page may answer an
/// older request and repeat entries the relay host has since applied from
/// live revokes: those at or below `applied` are skipped. The rest apply in
/// order, as [`check_revoke`]. Then `latest_seq` below the last entry or
/// below `head` is `meaning.stale_sequence`, and an empty page while
/// `latest_seq` is above `applied` is `meaning.sequence_gap`. Returns the
/// new position, and the relay host applies only the entries above the old
/// `applied`: when it is not synced, the page was partial and the relay
/// host sends `revocation_sync` again from the new `applied`.
pub fn check_revocations(
    revokes: &[Revoke],
    latest_seq: u64,
    log: RevocationLog,
) -> Result<RevocationLog, ErrorTag> {
    let mut last = log.applied;
    let mut previous: Option<u64> = None;
    for revoke in revokes {
        let seq = *revoke.seq;
        // The log starts at 1; nothing is ever applied at 0.
        if seq == 0 {
            return Err(ErrorTag::MeaningStaleSequence);
        }
        if let Some(p) = previous {
            check_revoke(revoke, p)?;
        }
        previous = Some(seq);
        if seq <= log.applied {
            continue;
        }
        check_revoke(revoke, last)?;
        last = seq;
    }
    if latest_seq < last || latest_seq < log.head {
        return Err(ErrorTag::MeaningStaleSequence);
    }
    if revokes.is_empty() && latest_seq > log.applied {
        return Err(ErrorTag::MeaningSequenceGap);
    }
    Ok(RevocationLog {
        applied: last,
        head: latest_seq,
    })
}

/// What the provider remembers about the approvals it issued: each
/// approval ID and the operation it was issued for.
#[derive(Clone, Debug)]
pub struct Ledger<'a> {
    /// `(approval_id, operation_id)` for every approval issued.
    pub approvals: &'a [(&'a str, &'a str)],
}

/// The provider's check of a receipt. A receipt that names an approval
/// must name the operation that approval was issued for; an approval the
/// provider never issued, or issued for another operation, is
/// `meaning.approval_consumed`, and the provider settles nothing on it.
/// A repeated receipt for the same operation passes: the provider
/// de-duplicates by operation ID.
pub fn check_receipt(receipt: &Receipt, ledger: &Ledger<'_>) -> Result<(), ErrorTag> {
    if let Some(approval_id) = &receipt.approval_id {
        let bound = ledger
            .approvals
            .iter()
            .find(|(id, _)| *id == approval_id.as_str())
            .map(|(_, op)| *op);
        if bound != Some(receipt.operation_id.as_str()) {
            return Err(ErrorTag::MeaningApprovalConsumed);
        }
    }
    Ok(())
}

/// The `receipt_query` the provider is waiting on.
#[derive(Clone, Debug)]
pub struct Query<'a> {
    /// The query ID it sent.
    pub query_id: &'a str,
    /// The operations it asked about.
    pub operation_ids: &'a [&'a str],
}

/// The provider's check of a `receipt_answer`. Order: a query ID other
/// than the open query's (`meaning.unknown_operation`); then the
/// operations the receipts, `pending` and `missing` name together must be
/// exactly the ones asked about, each once (`meaning.wrong_operation`);
/// then each receipt as [`check_receipt`]. The provider keeps a pending
/// operation's hold as it is and asks again later; only a missing one,
/// which the relay host can never dispatch, waits for a person.
pub fn check_receipt_answer(
    query_id: &str,
    receipts: &[Receipt],
    pending: &[&str],
    missing: &[&str],
    query: &Query<'_>,
    ledger: &Ledger<'_>,
) -> Result<(), ErrorTag> {
    if query_id != query.query_id {
        return Err(ErrorTag::MeaningUnknownOperation);
    }
    let mut seen: Vec<&str> = Vec::with_capacity(query.operation_ids.len());
    let named = receipts
        .iter()
        .map(|r| r.operation_id.as_str())
        .chain(pending.iter().copied())
        .chain(missing.iter().copied());
    for op in named {
        if !query.operation_ids.contains(&op) || seen.contains(&op) {
            return Err(ErrorTag::MeaningWrongOperation);
        }
        seen.push(op);
    }
    if seen.len() != query.operation_ids.len() {
        return Err(ErrorTag::MeaningWrongOperation);
    }
    receipts.iter().try_for_each(|r| check_receipt(r, ledger))
}

/// The relay host's check of a `receipt_ack`: it must name an operation
/// and receipt sequence number still being resent
/// (`meaning.unknown_operation`).
pub fn check_receipt_ack(
    operation_id: &str,
    seq: u64,
    pending: &[(&str, u64)],
) -> Result<(), ErrorTag> {
    if !pending.contains(&(operation_id, seq)) {
        return Err(ErrorTag::MeaningUnknownOperation);
    }
    Ok(())
}

/// Latch's check of a `lease_request` against its own generation and
/// capabilities: the request's lists must negotiate and include
/// `seam.lease`. Returns the capabilities both sides use, in latch's order,
/// which a `lease` reply carries. A failure here is an `error` reply and
/// closes the channel; a refusal (`LeaseRefusal`) is decided after it.
pub fn check_lease_request(
    request: &LeaseRequest,
    generation: &str,
    capabilities: &[Capability],
) -> Result<Vec<Capability>, ErrorTag> {
    negotiate_for(
        "seam.lease",
        generation,
        capabilities,
        &request.generation,
        &request.capabilities.0,
    )
}

/// The lease channel a request arrived on.
#[derive(Clone, Copy, Debug)]
pub enum LeaseChannel<'a> {
    /// fd 3 from `latch mcp serve`, bound to this agent session.
    Fronted { agent: &'a str },
    /// The latch daemon's lease socket.
    Direct,
}

/// The grant latch holds for the agent a request names (direct) or the
/// channel is bound to (fronted).
#[derive(Clone, Debug)]
pub struct LeaseGrant<'a> {
    pub agent: &'a str,
    pub identities: &'a [&'a str],
    pub scopes: &'a [Scope],
    /// The person made this grant eligible for direct issuance.
    pub direct: bool,
    pub revoked: bool,
    pub expired: bool,
}

/// What latch knows when it decides a negotiated `lease_request`.
#[derive(Clone, Debug)]
pub struct LeaseState<'a> {
    pub channel: LeaseChannel<'a>,
    /// The grant for the named or bound agent, if latch has one.
    pub grant: Option<LeaseGrant<'a>>,
    /// Latch cannot sign now, for example while it is locked.
    pub unavailable: bool,
}

/// Latch's decision on a negotiated `lease_request`: the refusal, in the
/// order `LeaseRefusal` lists, or `None` to issue the lease. The direct path
/// answers only `unavailable` or `not_granted`, so a caller learns nothing
/// about which agents exist or were revoked.
pub fn lease_refusal(request: &LeaseRequest, state: &LeaseState<'_>) -> Option<LeaseRefusal> {
    if state.unavailable {
        return Some(LeaseRefusal::Unavailable);
    }
    let grant = match state.channel {
        LeaseChannel::Fronted { agent } => {
            if request.agent.as_ref().is_some_and(|a| a.as_str() != agent) {
                return Some(LeaseRefusal::WrongAgent);
            }
            let Some(grant) = state.grant.as_ref().filter(|g| g.agent == agent) else {
                return Some(LeaseRefusal::NotGranted);
            };
            if grant.revoked {
                return Some(LeaseRefusal::Revoked);
            }
            grant
        }
        LeaseChannel::Direct => {
            let named = request.agent.as_ref().map(|a| a.as_str());
            match state.grant.as_ref() {
                Some(g) if Some(g.agent) == named && g.direct && !g.revoked => g,
                _ => return Some(LeaseRefusal::NotGranted),
            }
        }
    };
    let identities_covered = request.identities.as_ref().is_none_or(|ids| {
        ids.0
            .iter()
            .all(|id| grant.identities.contains(&id.as_str()))
    });
    let scopes_covered = request.scopes.0.iter().all(|s| grant.scopes.contains(s));
    if grant.expired || !identities_covered || !scopes_covered {
        return Some(LeaseRefusal::NotGranted);
    }
    None
}

/// A session lease the provider issued, as it stands when a descriptor
/// naming it arrives.
#[derive(Clone, Copy, Debug)]
pub struct IssuedLease<'a> {
    pub identities: &'a [&'a str],
    /// A revoke covers the lease or a parent of it.
    pub revoked: bool,
    pub expires_at_ms: u64,
    /// The signed lease's `parent_expires_at_ms`.
    pub parent_expires_at_ms: Option<u64>,
}

/// Why the provider denies a descriptor before any policy: `lease` is its
/// own record of the lease the descriptor names, if it names one and there
/// is one. `None` means policy decides (or, for `observe` and `human`, that
/// nothing does).
///
/// - no such lease, or a revoked one: `revoked`;
/// - an Identity the lease does not cover: `not_granted`;
/// - an expired lease: `not_granted`. For a `page` descriptor alone, the
///   lease counts until its parent expires, so a sign-in page keeps working
///   while the agent's handoff is unresolved. The provider cannot see that
///   and relies on the relay host to ask past expiry only then.
pub fn lease_denies(
    descriptor: &Descriptor,
    lease: Option<&IssuedLease<'_>>,
    now_ms: u64,
) -> Option<DenyReason> {
    let (identity, page) = match descriptor {
        Descriptor::Action { identity, .. } => (identity, false),
        Descriptor::Page { identity, .. } => (identity, true),
        Descriptor::Observe { .. } | Descriptor::Human { .. } => return None,
    };
    let Some(lease) = lease.filter(|l| !l.revoked) else {
        return Some(DenyReason::Revoked);
    };
    let ends = match lease.parent_expires_at_ms {
        Some(parent) if page => parent,
        _ => lease.expires_at_ms,
    };
    if now_ms >= ends || !lease.identities.contains(&identity.as_str()) {
        return Some(DenyReason::NotGranted);
    }
    None
}

/// A person's approval of a read that is not used up yet. Everything but the
/// expiry comes from the read they were asked about.
#[derive(Clone, Debug)]
pub struct ReadApproval<'a> {
    pub lease_id: &'a str,
    pub identity: &'a str,
    pub op: ActionOp,
    pub origin: &'a str,
    pub expires_at_ms: u64,
}

/// Whether `approval` covers one origin of a read, so the relay host uses it
/// up instead of asking the provider again. False for every other descriptor,
/// scroll and tab included, whatever the approval says.
pub fn read_approved(descriptor: &Descriptor, approval: &ReadApproval<'_>, now_ms: u64) -> bool {
    let Descriptor::Action {
        op: op @ (ActionOp::Read | ActionOp::Snapshot | ActionOp::Screenshot),
        identity,
        lease_id,
        origin,
        ..
    } = descriptor
    else {
        return false;
    };
    now_ms < approval.expires_at_ms
        && *op == approval.op
        && **lease_id == *approval.lease_id
        && **identity == *approval.identity
        && **origin == *approval.origin
}

/// The adapter's check of a lease reply against the request it has open:
/// a `lease` or `refused` reply must name that request
/// (`meaning.unknown_operation`), and a `lease` reply's capabilities must
/// include `seam.lease` and name only capabilities the request offered
/// (`meaning.no_common_capability`). The adapter does not open the lease;
/// the relay host verifies it in the agent handshake.
pub fn check_lease_reply(
    reply: &LeaseReply,
    open_request_id: &str,
    offered: &[Capability],
) -> Result<(), ErrorTag> {
    match reply {
        LeaseReply::Lease {
            request_id,
            capabilities,
            ..
        } => {
            if request_id.as_str() != open_request_id {
                return Err(ErrorTag::MeaningUnknownOperation);
            }
            if !capabilities.0.iter().any(|c| c.as_str() == "seam.lease")
                || !capabilities.0.iter().all(|c| offered.contains(c))
            {
                return Err(ErrorTag::MeaningNoCommonCapability);
            }
            Ok(())
        }
        LeaseReply::Refused { request_id, .. } if request_id.as_str() != open_request_id => {
            Err(ErrorTag::MeaningUnknownOperation)
        }
        LeaseReply::Refused { .. } | LeaseReply::Error { .. } => Ok(()),
    }
}

/// The offline queue limit for a login jar: 24 hours (SEAM C2, P5's QMAX).
pub const SYNC_QUEUE_LIMIT_MS: u64 = 24 * 60 * 60 * 1000;

/// What the relay host knows about a sync frame's key and site when it
/// decides the frame (SEAM C2, P5). The key passed the auth stage, so it is
/// paired with this host.
pub struct SyncHost<'a> {
    /// The provider granted the key and the host has not applied its removal.
    pub member: bool,
    /// The highest sequence number the host has seen from the key.
    pub last_seq: u64,
    /// The highest logout count the host has seen in a logout from the key.
    pub logouts: u64,
    /// The Identity's sync switch.
    pub sync_on: bool,
    /// The host could admit an agent operation now: provider channel up,
    /// revocation log synced, heartbeat fresh (C5).
    pub current: bool,
    /// An import of the frame's site is being checked.
    pub checking: bool,
    /// The host's current sealing key (base64url X25519).
    pub sealing_key: &'a str,
    /// The recipe versions the host has for the site; empty when it has no
    /// recipe for it.
    pub recipe_versions: &'a [u64],
    /// The site's epoch and whether a member has selected it under it.
    pub epoch: u64,
    pub selected: bool,
    /// The host's browser holds a session for the site that the recipe's
    /// logged-in check accepts.
    pub valid_session: bool,
    pub now_ms: u64,
}

/// The relay host's decision on a sync frame, in the order SyncOutcome
/// lists (P5's `receive`). None for a state read, which decides nothing.
/// A logout needs only a paired key; a delete applies by its epoch, whatever
/// its sequence number, the switch and whether the host still has a recipe
/// for the site.
pub fn decide_sync(frame: &SyncFrame, host: &SyncHost<'_>) -> Option<SyncOutcome> {
    use SyncOutcome as O;
    let below_logout = matches!(frame, SyncFrame::Jar { logouts, .. } if logouts.0 < host.logouts);
    let (seq, epoch) = match frame {
        SyncFrame::State { .. } => return None,
        SyncFrame::Logout { .. } => return Some(O::Logout),
        SyncFrame::Jar { seq, epoch, .. }
        | SyncFrame::Select { seq, epoch, .. }
        | SyncFrame::Delete { seq, epoch, .. } => (seq.get(), epoch.0),
    };
    let delete = matches!(frame, SyncFrame::Delete { .. });
    let select = matches!(frame, SyncFrame::Select { .. });
    let recipe_known = match frame {
        SyncFrame::Jar { recipe_version, .. } => {
            host.recipe_versions.contains(&recipe_version.get())
        }
        SyncFrame::Select { .. } => !host.recipe_versions.is_empty(),
        _ => true,
    };
    Some(if !host.member {
        O::NotMember
    } else if (!delete && seq <= host.last_seq) || below_logout {
        O::Replay
    } else if !delete && !host.sync_on {
        O::SyncOff
    } else if !host.current {
        O::Unavailable
    } else if host.checking && !select {
        O::Busy
    } else if matches!(frame, SyncFrame::Jar { sealing_key, .. } if sealing_key.as_str() != host.sealing_key)
    {
        O::StaleHostKey
    } else if !recipe_known {
        O::UnknownRecipe
    } else if epoch != host.epoch {
        O::StaleEpoch
    } else if select {
        O::Select
    } else if delete {
        O::Delete
    } else if !host.selected {
        O::NotSelected
    } else if let SyncFrame::Jar {
        exported_at_ms,
        replace,
        ..
    } = frame
    {
        if host.now_ms.saturating_sub(exported_at_ms.0) > SYNC_QUEUE_LIMIT_MS {
            O::Expired
        } else if host.valid_session && !replace.0 {
            O::Kept
        } else {
            O::Import
        }
    } else {
        unreachable!("every other frame returned above")
    })
}

/// What an extension has open with its relay host: its own key ID, the
/// sequence numbers of frames it sent without a reply yet, the nonces of
/// state reads without a reply, and the newest state_seq it applied.
pub struct OpenSync<'a> {
    pub key_id: &'a str,
    pub seqs: &'a [u64],
    pub nonces: &'a [&'a str],
    pub state_seq: u64,
}

/// The extension's check of a host's sync reply (after its envelope
/// verified with the host's key): it must answer one of this key's open
/// frames or reads (`meaning.unknown_operation`), and its state must not be
/// older than the newest applied (`meaning.stale_sequence`).
pub fn check_sync_reply(reply: &SyncReply, open: &OpenSync<'_>) -> Result<(), ErrorTag> {
    let (key_id, answers, state) = match reply {
        SyncReply::Outcome {
            key_id, seq, state, ..
        } => (key_id, open.seqs.contains(&seq.get()), state),
        SyncReply::State {
            key_id,
            nonce,
            state,
        } => (key_id, open.nonces.contains(&nonce.as_str()), state),
    };
    if key_id.as_str() != open.key_id || !answers {
        return Err(ErrorTag::MeaningUnknownOperation);
    }
    if state.state_seq.0 < open.state_seq {
        return Err(ErrorTag::MeaningStaleSequence);
    }
    Ok(())
}

/// The relay host's check of a provider's member grant (after its envelope
/// verified with the provider's key): it must name a key the host asked
/// about (`meaning.unknown_operation`).
pub fn check_member(member: &Member, requested: &[&str]) -> Result<(), ErrorTag> {
    if requested.contains(&member.key_id.as_str()) {
        Ok(())
    } else {
        Err(ErrorTag::MeaningUnknownOperation)
    }
}

pub use crate::recipe::{check_jar_contents, check_recipe};
