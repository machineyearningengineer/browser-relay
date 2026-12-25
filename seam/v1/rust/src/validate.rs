//! The schema stage: JSON Schema validators generated from
//! `seam.schema.json` at compile time, one per message a peer decodes.

use serde_json::Value;

/// A message a peer decodes from bytes: a top-level frame, or the payload of
/// a signed envelope.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Target {
    /// Every frame on an agent connection before negotiation finishes.
    Handshake,
    /// A signed message.
    Envelope,
    /// The payload of an envelope whose `payload_type` is `session_lease`.
    SessionLease,
    /// The payload of an envelope whose `payload_type` is `decision`.
    Decision,
    /// The payload of an envelope whose `payload_type` is `approval`.
    Approval,
    /// What the relay host reports for an operation.
    Descriptor,
    /// The result of one operation.
    Receipt,
    /// Every frame on the provider channel before negotiation finishes.
    ProviderHandshake,
    /// A frame the relay host sends on the provider channel after negotiation.
    HostToProvider,
    /// A frame the provider sends on the provider channel after negotiation.
    ProviderToHost,
    /// The payload of an envelope whose `payload_type` is `dispatch_ack`.
    DispatchAck,
    /// The payload of an envelope whose `payload_type` is `revoke`.
    Revoke,
    /// The payload of an envelope whose `payload_type` is `heartbeat`.
    Heartbeat,
    /// Every frame on a pairing connection.
    Pairing,
    /// The adapter's request on a lease channel.
    LeaseRequest,
    /// Latch's answer on a lease channel.
    LeaseReply,
    /// A browser extension's frame to its relay host.
    SyncToHost,
    /// A relay host's frame to a paired browser extension.
    SyncToExtension,
    /// The payload of an envelope whose `payload_type` is `sync`.
    SyncFrame,
    /// The payload of an envelope whose `payload_type` is `sync_reply`.
    SyncReply,
    /// The payload of an envelope whose `payload_type` is `member`.
    Member,
    /// The payload of an envelope whose `payload_type` is `passkey_approval`.
    PasskeyApproval,
    /// A checked-in site recipe (SEAM C2).
    SiteRecipe,
    /// The plaintext of a sealed jar.
    JarContents,
}

impl Target {
    /// Every target, in schema order.
    pub const ALL: [Target; 24] = [
        Target::Handshake,
        Target::Envelope,
        Target::SessionLease,
        Target::Decision,
        Target::Approval,
        Target::Descriptor,
        Target::Receipt,
        Target::ProviderHandshake,
        Target::HostToProvider,
        Target::ProviderToHost,
        Target::DispatchAck,
        Target::Revoke,
        Target::Heartbeat,
        Target::Pairing,
        Target::LeaseRequest,
        Target::LeaseReply,
        Target::SyncToHost,
        Target::SyncToExtension,
        Target::SyncFrame,
        Target::SyncReply,
        Target::Member,
        Target::PasskeyApproval,
        Target::SiteRecipe,
        Target::JarContents,
    ];

    /// The schema definition name, as fixtures spell it.
    pub fn name(self) -> &'static str {
        match self {
            Target::Handshake => "Handshake",
            Target::Envelope => "Envelope",
            Target::SessionLease => "SessionLease",
            Target::Decision => "Decision",
            Target::Approval => "Approval",
            Target::Descriptor => "Descriptor",
            Target::Receipt => "Receipt",
            Target::ProviderHandshake => "ProviderHandshake",
            Target::HostToProvider => "HostToProvider",
            Target::ProviderToHost => "ProviderToHost",
            Target::DispatchAck => "DispatchAck",
            Target::Revoke => "Revoke",
            Target::Heartbeat => "Heartbeat",
            Target::Pairing => "Pairing",
            Target::LeaseRequest => "LeaseRequest",
            Target::LeaseReply => "LeaseReply",
            Target::SyncToHost => "SyncToHost",
            Target::SyncToExtension => "SyncToExtension",
            Target::SyncFrame => "SyncFrame",
            Target::SyncReply => "SyncReply",
            Target::Member => "Member",
            Target::PasskeyApproval => "PasskeyApproval",
            Target::SiteRecipe => "SiteRecipe",
            Target::JarContents => "JarContents",
        }
    }

    /// Looks a target up by its schema definition name.
    pub fn from_name(name: &str) -> Option<Target> {
        Target::ALL.into_iter().find(|t| t.name() == name)
    }

    /// Whether `value` satisfies this target's schema.
    pub fn is_valid(self, value: &Value) -> bool {
        match self {
            Target::Handshake => Handshake::is_valid(value),
            Target::Envelope => Envelope::is_valid(value),
            Target::SessionLease => SessionLease::is_valid(value),
            Target::Decision => Decision::is_valid(value),
            Target::Approval => Approval::is_valid(value),
            Target::Descriptor => Descriptor::is_valid(value),
            Target::Receipt => Receipt::is_valid(value),
            Target::ProviderHandshake => ProviderHandshake::is_valid(value),
            Target::HostToProvider => HostToProvider::is_valid(value),
            Target::ProviderToHost => ProviderToHost::is_valid(value),
            Target::DispatchAck => DispatchAck::is_valid(value),
            Target::Revoke => Revoke::is_valid(value),
            Target::Heartbeat => Heartbeat::is_valid(value),
            Target::Pairing => Pairing::is_valid(value),
            Target::LeaseRequest => LeaseRequest::is_valid(value),
            Target::LeaseReply => LeaseReply::is_valid(value),
            Target::SyncToHost => SyncToHost::is_valid(value),
            Target::SyncToExtension => SyncToExtension::is_valid(value),
            Target::SyncFrame => SyncFrame::is_valid(value),
            Target::SyncReply => SyncReply::is_valid(value),
            Target::Member => Member::is_valid(value),
            Target::PasskeyApproval => PasskeyApproval::is_valid(value),
            Target::SiteRecipe => SiteRecipe::is_valid(value),
            Target::JarContents => JarContents::is_valid(value),
        }
    }
}

macro_rules! validators {
    ($($name:ident => $pointer:literal),* $(,)?) => {$(
        #[jsonschema::validator(
            path = "../seam.schema.json",
            pointer = $pointer,
            draft = Draft202012,
            pattern_options = { engine = regex, syntax = ecma262 },
            methods = { is_valid = true, validate = false, iter_errors = false, evaluate = false },
        )]
        struct $name;
    )*};
}

validators! {
    Handshake => "/$defs/Handshake",
    Envelope => "/$defs/Envelope",
    SessionLease => "/$defs/SessionLease",
    Decision => "/$defs/Decision",
    Approval => "/$defs/Approval",
    Descriptor => "/$defs/Descriptor",
    Receipt => "/$defs/Receipt",
    ProviderHandshake => "/$defs/ProviderHandshake",
    HostToProvider => "/$defs/HostToProvider",
    ProviderToHost => "/$defs/ProviderToHost",
    DispatchAck => "/$defs/DispatchAck",
    Revoke => "/$defs/Revoke",
    Heartbeat => "/$defs/Heartbeat",
    Pairing => "/$defs/Pairing",
    LeaseRequest => "/$defs/LeaseRequest",
    LeaseReply => "/$defs/LeaseReply",
    SyncToHost => "/$defs/SyncToHost",
    SyncToExtension => "/$defs/SyncToExtension",
    SyncFrame => "/$defs/SyncFrame",
    SyncReply => "/$defs/SyncReply",
    Member => "/$defs/Member",
    PasskeyApproval => "/$defs/PasskeyApproval",
    SiteRecipe => "/$defs/SiteRecipe",
    JarContents => "/$defs/JarContents",
}
