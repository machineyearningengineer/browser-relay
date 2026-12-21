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
}

impl Target {
    /// Every target, in schema order.
    pub const ALL: [Target; 7] = [
        Target::Handshake,
        Target::Envelope,
        Target::SessionLease,
        Target::Decision,
        Target::Approval,
        Target::Descriptor,
        Target::Receipt,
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
}
