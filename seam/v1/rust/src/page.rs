//! What the relay host does with a request a page makes by itself (SEAM C3).
//!
//! A reference check like those in [`crate::meaning`]: the host keeps this
//! state, and every implementation gives the same answer for the same input.

use serde::Deserialize;

use crate::types::{ConsequenceClass, Descriptor, HttpMethod, PageOp};

/// How long after its dispatch an action covers the requests it causes.
pub const ACTION_WINDOW_MS: u64 = 10_000;

/// Who drove last.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Driver {
    /// An agent, still connected or not.
    Agent {
        agent: String,
        lease_id: String,
        /// A revoke covers the lease or its parent.
        revoked: bool,
        expires_at_ms: u64,
        /// The signed lease's `parent_expires_at_ms`.
        parent_expires_at_ms: Option<u64>,
        /// The agent opened a `handoff` that is not resolved yet.
        handoff_unresolved: bool,
    },
    /// A person, their viewer still connected or not.
    Person {},
    /// Nobody has driven this profile yet, by the host's saved record.
    Nobody {},
    /// The host cannot tell: that record is missing or unreadable.
    Unknown {},
}

/// The last action the host dispatched for the agent that drove last. A read
/// is not one; a scroll or tab is, and ends an earlier action's window, but
/// its class is `read`, so it opens none.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LastAction {
    /// The tab it acted on.
    pub tab: String,
    pub class: ConsequenceClass,
    /// The origin its verdict was for.
    pub origin: String,
    pub dispatched_at_ms: u64,
}

/// A gate for a page request that still waits for a person.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenGate {
    pub agent: String,
    pub identity: String,
    pub origin: String,
    pub class: ConsequenceClass,
}

/// A person's approval of a page request that left no standing grant, not used
/// up yet. Everything but the expiry comes from the request they were asked
/// about.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageApproval {
    pub lease_id: String,
    pub identity: String,
    pub op: PageOp,
    pub class: ConsequenceClass,
    pub origin: String,
    pub url: String,
    pub method: Option<HttpMethod>,
    pub expires_at_ms: u64,
}

/// An `allow` the provider gave for an earlier page request.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageAllow {
    pub lease_id: String,
    pub identity: String,
    pub op: PageOp,
    pub class: ConsequenceClass,
    pub origin: String,
    pub initiator: Option<String>,
    /// The decision's own expiry.
    pub expires_at_ms: u64,
}

/// The host's state when the request arrives.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageHost {
    pub driver: Driver,
    /// The provider channel is up, its heartbeat recent and its revocation
    /// log synced (C5).
    pub provider_current: bool,
    pub last_action: Option<LastAction>,
    pub allows: Vec<PageAllow>,
    pub open_gates: Vec<OpenGate>,
    pub approvals: Vec<PageApproval>,
}

/// Where the request came from.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageSource {
    /// Its tab, or `None` for a worker the host cannot give one.
    pub tab: Option<String>,
    /// The tab is touched, or the host cannot trace the request to an
    /// untouched one.
    pub touched: bool,
    /// For a redirect of a request an action covered: that action's origin.
    pub redirect_covered_by: Option<String>,
}

/// What the host does with the request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PageOutcome {
    /// It goes through and the provider is not asked.
    LetThrough,
    /// It goes through and uses up the approval that matches it.
    UseApproval,
    /// The host sends its descriptor and does what the provider answers. If
    /// that is a gate, the request fails at once.
    Ask,
    /// It fails and the provider is not asked.
    Refuse,
    /// The host could not stop it. It sends the descriptor, once the provider
    /// channel is up, and gets no answer. Nothing may say it was refused.
    Report,
}

/// Decides a `page` descriptor's request, in the order written here. Any other
/// descriptor is not a page's and gets `None`.
pub fn page_outcome(
    descriptor: &Descriptor,
    source: &PageSource,
    host: &PageHost,
    now_ms: u64,
) -> Option<PageOutcome> {
    let Descriptor::Page {
        identity,
        op,
        class,
        origin,
        url,
        method,
        initiator,
        reported_only,
        ..
    } = descriptor
    else {
        return None;
    };
    if !source.touched {
        return Some(PageOutcome::LetThrough);
    }
    let (agent, lease_id, ends) = match &host.driver {
        Driver::Person {} | Driver::Nobody {} => return Some(PageOutcome::LetThrough),
        _ if reported_only.is_some() => return Some(PageOutcome::Report),
        Driver::Unknown {} | Driver::Agent { revoked: true, .. } => {
            return Some(PageOutcome::Refuse);
        }
        Driver::Agent {
            agent,
            lease_id,
            expires_at_ms,
            parent_expires_at_ms,
            handoff_unresolved,
            ..
        } => {
            let parent = parent_expires_at_ms.filter(|_| *handoff_unresolved);
            (agent, lease_id, parent.unwrap_or(*expires_at_ms))
        }
    };
    if now_ms >= ends || !host.provider_current {
        return Some(PageOutcome::Refuse);
    }
    let in_window = host.last_action.as_ref().is_some_and(|a| {
        source.tab.as_ref() == Some(&a.tab)
            && a.class != ConsequenceClass::Read
            && a.origin == **origin
            && now_ms < a.dispatched_at_ms.saturating_add(ACTION_WINDOW_MS)
    });
    if in_window || source.redirect_covered_by.as_ref() == Some(&**origin) {
        return Some(PageOutcome::LetThrough);
    }
    let allowed = host.allows.iter().any(|a| {
        now_ms < a.expires_at_ms
            && a.lease_id == *lease_id
            && a.identity == **identity
            && a.op == *op
            && a.class == *class
            && a.origin == **origin
            && a.initiator.as_deref() == initiator.as_ref().map(|i| i.as_str())
    });
    if allowed {
        return Some(PageOutcome::LetThrough);
    }
    let approved = host.approvals.iter().any(|a| {
        now_ms < a.expires_at_ms
            && a.lease_id == *lease_id
            && a.identity == **identity
            && a.op == *op
            && a.class == *class
            && a.origin == **origin
            && a.url == **url
            && a.method == *method
    });
    if approved {
        return Some(PageOutcome::UseApproval);
    }
    let waiting = host.open_gates.iter().any(|g| {
        g.agent == *agent && g.identity == **identity && g.origin == **origin && g.class == *class
    });
    Some(if waiting {
        PageOutcome::Refuse
    } else {
        PageOutcome::Ask
    })
}
