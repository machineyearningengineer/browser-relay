// Generated from seam/v1/seam.schema.json by scripts/seam/gen-ts.mjs. Do not edit.

/**
 * The target element's accessible name, truncated by the relay host after it redacts any URL in it as it redacts a descriptor's url. Never a field value.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "AccessibleName".
 */
export type AccessibleName = string;
/**
 * Input the driver dispatches.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ActionOp".
 */
export type ActionOp = "click" | "key" | "type" | "fill" | "upload" | "navigate";
/**
 * The site adapter that read the evidence.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "AdapterId".
 */
export type AdapterId = string;
/**
 * An amount in ISO 4217 minor units as a decimal string (at most 19 digits, so it fits u64).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "MinorUnits".
 */
export type MinorUnits = string;
/**
 * An ISO 4217 currency code.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Currency".
 */
export type Currency = string;
/**
 * A destination or account as the site adapter read it from the page.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Party".
 */
export type Party = string;
/**
 * The agent a lease is issued to, as the provider names it.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "AgentName".
 */
export type AgentName = string;
/**
 * An opaque identifier assigned by the side that creates the object.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Id".
 */
export type Id = string;
/**
 * A web origin exactly as the WHATWG URL standard serializes it: lowercase scheme and host, no default port, a port from 1 to 65535 without leading zeros, an IPv6 address compressed, a host ending in a number only as four decimal octets; no path. The decoders check what the pattern cannot.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Origin".
 */
export type Origin = string;
/**
 * A non-negative integer that JavaScript represents exactly (at most 2^53 - 1). Larger values, such as money, are decimal strings.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Uint53".
 */
export type Uint53 = number;
/**
 * The driver ticket the relay host issued for the current epoch.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Ticket".
 */
export type Ticket = string;
/**
 * What the person decided.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ApprovalOutcome".
 */
export type ApprovalOutcome = "approved" | "denied";
/**
 * The target element's ARIA role.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "AriaRole".
 */
export type AriaRole = string;
/**
 * An opaque correlation tag from the caller, such as Job Harness's ACP session ID. Correlation only, never identity or authority.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "CallerTag".
 */
export type CallerTag = string;
/**
 * A capability name. Unknown names are ignored; only the intersection of both lists is used. seam/v1 defines seam.core (agent connections, descriptors, decisions, approvals, receipts), seam.money (adapter evidence and spend), seam.provider (the provider channel), seam.pairing (SPAKE2+ pairing), seam.caller_meta (the caller field) and seam.lease (the lease request).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Capability".
 */
export type Capability = string;
/**
 * Capabilities a peer supports, or the negotiated intersection.
 *
 * @maxItems 64
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Capabilities".
 */
export type Capabilities = Capability[];
/**
 * What the handshake proof binds besides the nonce: unix (a local or SSH-forwarded Unix socket; nothing else) or tls-exporter (the pinned TLS connection's exporter value).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ChannelBinding".
 */
export type ChannelBinding = "unix" | "tls-exporter";
/**
 * What an operation can cause (SEAM C3). Anything not classified with confidence is unknown.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ConsequenceClass".
 */
export type ConsequenceClass =
  "read" | "navigate" | "input" | "submit" | "login" | "pay" | "send" | "delete" | "unknown";
/**
 * For a login action: restore loads a login the relay host already holds; credentials enters them. Absent means credentials.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "LoginKind".
 */
export type LoginKind = "restore" | "credentials";
/**
 * The provider's answer for one operation.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Verdict".
 */
export type Verdict =
  | {
      type: "allow";
    }
  | {
      type: "gate";
      request_id: Id;
      kind: GateKind;
    }
  | {
      type: "deny";
      reason: DenyReason;
    }
  | {
      type: "hide";
    };
/**
 * ask: a person approves or denies. human_step: a person must do this step themselves.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "GateKind".
 */
export type GateKind = "ask" | "human_step";
/**
 * Why a provider denied an operation.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "DenyReason".
 */
export type DenyReason = "policy" | "not_granted" | "cap_exceeded" | "revoked" | "level";
/**
 * What the relay host reports for everything that happens in a browser (SEAM C3), in four variants with different attribution.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Descriptor".
 */
export type Descriptor =
  | {
      type: "action";
      operation_id: Id;
      identity: IdentityName;
      /**
       * An opaque identifier assigned by the side that creates the object.
       */
      lease_id: string;
      op: ActionOp;
      class: ConsequenceClass;
      origin: Origin;
      url: Url;
      target?: Target;
      field_names?: FieldNames;
      /**
       * Present and true when the input goes to a password field.
       */
      password_field?: boolean;
      login?: LoginKind;
      epoch: Uint53;
      ticket: Ticket;
      evidence?: AdapterEvidence;
      at_ms: Uint53;
      caller?: CallerMeta;
    }
  | {
      type: "observe";
      identity: IdentityName;
      /**
       * An opaque identifier assigned by the side that creates the object.
       */
      lease_id: string;
      op: ObserveOp;
      connection_id: Id;
      origin?: Origin;
      url?: Url;
      at_ms: Uint53;
      caller?: CallerMeta;
    }
  | {
      type: "page";
      operation_id: Id;
      identity: IdentityName;
      /**
       * An opaque identifier assigned by the side that creates the object.
       */
      lease_id?: string;
      op: PageOp;
      class: ConsequenceClass;
      origin: Origin;
      url: Url;
      method?: HttpMethod;
      initiator?: Origin;
      epoch: Uint53;
      ticket: Ticket;
      at_ms: Uint53;
    }
  | {
      type: "human";
      identity: IdentityName;
      op: HumanOp;
      origin?: Origin;
      url?: Url;
      epoch: Uint53;
      at_ms: Uint53;
    };
/**
 * A named browser (Identity), such as mac-chrome.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "IdentityName".
 */
export type IdentityName = string;
/**
 * The sanitized URL a descriptor reports: its origin (exactly the descriptor's origin, default port omitted) and a path, or about:blank. No userinfo, path parameters, query or fragment; printable ASCII only. The path is the one a site recipe or adapter template allows; otherwise only "/". A WebSocket reports its handshake URL, wss as https and ws as http.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Url".
 */
export type Url = string;
/**
 * A form field's name or label, with any URL in it redacted as a descriptor's url is. Field values are never sent.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "FieldName".
 */
export type FieldName = string;
/**
 * Names of the form fields an action fills.
 *
 * @maxItems 64
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "FieldNames".
 */
export type FieldNames = FieldName[];
/**
 * A read that changes nothing.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ObserveOp".
 */
export type ObserveOp = "status" | "screenshot" | "snapshot" | "read" | "events";
/**
 * Something the page does by itself, seen through CDP's Fetch domain or target auto-attach.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "PageOp".
 */
export type PageOp = "navigation" | "request" | "websocket" | "worker";
/**
 * An HTTP request method.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "HttpMethod".
 */
export type HttpMethod = string;
/**
 * What a person does in the viewer.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "HumanOp".
 */
export type HumanOp = "click" | "key" | "type" | "navigate" | "takeover" | "handback";
/**
 * The provider's answer to a dispatch intent.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "DispatchOutcome".
 */
export type DispatchOutcome =
  | {
      type: "reserved";
      hold_id: Id;
    }
  | {
      type: "refused";
      reason: RefusalReason;
    };
/**
 * Why an operation was refused before dispatching (Action lifecycle).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "RefusalReason".
 */
export type RefusalReason =
  | "denied"
  | "hidden"
  | "approval_denied"
  | "approval_expired"
  | "revalidation_failed"
  | "revoked"
  | "epoch_changed"
  | "takeover"
  | "cap_exceeded"
  | "provider_unreachable"
  | "dispatch_not_acked";
/**
 * What a signed envelope carries. It is part of the signed bytes.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "PayloadType".
 */
export type PayloadType = "session_lease" | "decision" | "approval" | "dispatch_ack" | "revoke" | "heartbeat";
/**
 * base64url(SHA-256(raw 32-byte Ed25519 public key)), unpadded.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "KeyId".
 */
export type KeyId = string;
/**
 * The exact signed bytes, canonical unpadded base64url. The receiver verifies these bytes before it decodes them.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Payload".
 */
export type Payload = string;
/**
 * A 64-byte Ed25519 signature, canonical unpadded base64url.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Signature".
 */
export type Signature = string;
/**
 * Signed messages, at most 256 per message.
 *
 * @maxItems 256
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Envelopes".
 */
export type Envelopes = Envelope[];
/**
 * Why a message was rejected. The prefix is the decoding stage that rejected it. The set is closed: a new tag arrives only with a new capability. seam.pairing adds auth.bad_share and auth.bad_confirmation; seam.provider adds meaning.wrong_channel, meaning.stale_sequence, meaning.sequence_gap, meaning.unknown_operation and meaning.approval_consumed; seam.lease uses meaning.unknown_operation.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ErrorTag".
 */
export type ErrorTag =
  | "parse.too_large"
  | "parse.malformed"
  | "parse.duplicate_key"
  | "parse.bad_number"
  | "parse.too_deep"
  | "schema.invalid"
  | "auth.unknown_key"
  | "auth.bad_signature"
  | "auth.wrong_payload_type"
  | "auth.not_yet_valid"
  | "auth.expired"
  | "auth.scope"
  | "auth.bad_share"
  | "auth.bad_confirmation"
  | "meaning.version_mismatch"
  | "meaning.no_common_capability"
  | "meaning.wrong_operation"
  | "meaning.stale_epoch"
  | "meaning.stale_ticket"
  | "meaning.expired"
  | "meaning.replay"
  | "meaning.wrong_channel"
  | "meaning.stale_sequence"
  | "meaning.sequence_gap"
  | "meaning.unknown_operation"
  | "meaning.approval_consumed";
/**
 * A short human-readable explanation. Never contains a secret, grant or field value.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ErrorText".
 */
export type ErrorText = string;
/**
 * A protocol generation. This contract is seam/v1.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Generation".
 */
export type Generation = string;
/**
 * Protocol generations a peer supports.
 *
 * @minItems 1
 * @maxItems 4
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Generations".
 */
export type Generations = [Generation, ...Generation[]];
/**
 * The only messages accepted on an agent connection before version negotiation finishes (SEAM C1). Anything else closes the connection.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Handshake".
 */
export type Handshake =
  | {
      type: "hello";
      generation: Generation;
      tool: Tool;
      capabilities: Capabilities;
      nonce: Nonce;
      binding: ChannelBinding;
    }
  | {
      type: "auth";
      generation: Generation;
      tool: Tool;
      capabilities: Capabilities;
      scope: Scope;
      lease: Envelope;
      proof: Signature;
    }
  | {
      type: "welcome";
      connection_id: Id;
      agent: AgentName;
      lease_id: Id;
      scope: Scope;
      capabilities: Capabilities;
      epoch: Uint53;
    }
  | {
      type: "error";
      tag: ErrorTag;
      message?: ErrorText;
      supported?: Generations;
    };
/**
 * The name of the program on this side, so an error can say which one to update.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ToolName".
 */
export type ToolName = string;
/**
 * The program's release version.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ToolVersion".
 */
export type ToolVersion = string;
/**
 * 32 random bytes, canonical unpadded base64url.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Nonce".
 */
export type Nonce = string;
/**
 * What a connection may do: act (any operation, each authorized under C3) or observe (status and events only).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Scope".
 */
export type Scope = "act" | "observe";
/**
 * Identities a session lease covers.
 *
 * @minItems 1
 * @maxItems 64
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "IdentityNames".
 */
export type IdentityNames = [IdentityName, ...IdentityName[]];
/**
 * Operation IDs.
 *
 * @maxItems 256
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Ids".
 */
export type Ids = Id[];
/**
 * A 32-byte HMAC-SHA256 tag, canonical unpadded base64url.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Mac".
 */
export type Mac = string;
/**
 * A P-256 point, SEC1 uncompressed (65 bytes, first byte 0x04), canonical unpadded base64url.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "P256Point".
 */
export type P256Point = string;
/**
 * SPAKE2+ pairing (RFC 9383, P256-SHA256-HKDF-SHA256-HMAC-SHA256), the only messages on a pairing connection. Needs seam.pairing. The side that shows the 6-digit code is the verifier; the side the person types it into is the prover. Each side's Ed25519 key is its SPAKE2+ identity, so the confirmations prove both keys. Any reject aborts the pairing and burns the code.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Pairing".
 */
export type Pairing =
  | {
      type: "pair_hello";
      generation: Generation;
      tool: Tool;
      capabilities: Capabilities;
      pairing_id: Id;
    }
  | {
      type: "pair_share";
      generation: Generation;
      tool: Tool;
      capabilities: Capabilities;
      pairing_id: Id;
      key: PublicKey;
      share: P256Point;
    }
  | {
      type: "pair_reply";
      pairing_id: Id;
      key: PublicKey;
      share: P256Point;
      confirm: Mac;
    }
  | {
      type: "pair_confirm";
      pairing_id: Id;
      confirm: Mac;
    }
  | {
      type: "error";
      tag: ErrorTag;
      message?: ErrorText;
    };
/**
 * A raw 32-byte Ed25519 public key, canonical unpadded base64url.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "PublicKey".
 */
export type PublicKey = string;
/**
 * A policy level, with the same name and meaning in both tools (SEAM C3). Only a person raises a level; trusted applies only to the routes or Identities a person's relaxation names.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "PolicyLevel".
 */
export type PolicyLevel = "strict" | "default" | "trusted";
/**
 * The only messages accepted on the provider channel before version negotiation finishes (SEAM C1, C5). The relay host connects to its custody provider; both sides prove the keys they pinned at pairing. Anything else closes the connection.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ProviderHandshake".
 */
export type ProviderHandshake =
  | {
      type: "hello";
      generation: Generation;
      tool: Tool;
      capabilities: Capabilities;
      nonce: Nonce;
      binding: ChannelBinding;
    }
  | {
      type: "auth";
      generation: Generation;
      tool: Tool;
      capabilities: Capabilities;
      host_kid: KeyId;
      nonce: Nonce;
      proof: Signature;
    }
  | {
      type: "welcome";
      channel_id: Id;
      revocation_seq: Uint53;
      proof: Signature;
    }
  | {
      type: "error";
      tag: ErrorTag;
      message?: ErrorText;
      supported?: Generations;
    };
/**
 * Every frame the relay host sends on the provider channel after the handshake (SEAM C1, C5, Action lifecycle). Needs seam.provider. The channel is authenticated, so the relay host's messages are not signed.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "HostToProvider".
 */
export type HostToProvider =
  | {
      type: "describe";
      descriptor: Descriptor;
    }
  | {
      type: "dispatch_intent";
      operation_id: Id;
      epoch: Uint53;
      ticket: Ticket;
      approval_id?: Id;
      evidence: AdapterEvidence;
      at_ms: Uint53;
    }
  | {
      type: "receipt";
      receipt: Receipt;
    }
  | {
      type: "receipt_answer";
      query_id: Id;
      receipts: Receipts;
      pending: Ids;
      missing: Ids;
    }
  | {
      type: "revocation_sync";
      after_seq: Uint53;
    }
  | {
      type: "error";
      tag: ErrorTag;
      message?: ErrorText;
      operation_id?: Id;
    };
/**
 * How an operation ended. done means the driver finished; only adapter evidence read afterwards settles money.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ReceiptOutcome".
 */
export type ReceiptOutcome =
  | {
      type: "done";
    }
  | {
      type: "refused";
      reason: RefusalReason;
    }
  | {
      type: "unknown";
    };
/**
 * Receipts, at most 256 per message.
 *
 * @maxItems 256
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Receipts".
 */
export type Receipts = Receipt[];
/**
 * Every frame the provider sends on the provider channel after the handshake (SEAM C1, C5, Action lifecycle). Needs seam.provider. Decisions, approvals, dispatch acks, revokes and heartbeats are signed envelopes, because the relay host keeps them as evidence.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ProviderToHost".
 */
export type ProviderToHost =
  | {
      type: "decision";
      decision: Envelope;
    }
  | {
      type: "approval";
      approval: Envelope;
    }
  | {
      type: "dispatch_ack";
      ack: Envelope;
    }
  | {
      type: "revoke";
      revoke: Envelope;
    }
  | {
      type: "revocations";
      revokes: Envelopes;
      latest_seq: Uint53;
    }
  | {
      type: "heartbeat";
      heartbeat: Envelope;
    }
  | {
      type: "receipt_ack";
      operation_id: Id;
      seq: Uint53;
    }
  | {
      type: "receipt_query";
      query_id: Id;
      operation_ids: Ids;
    }
  | {
      type: "error";
      tag: ErrorTag;
      message?: ErrorText;
      operation_id?: Id;
    };
/**
 * Scopes a session lease allows.
 *
 * @minItems 1
 * @maxItems 2
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Scopes".
 */
export type Scopes = [Scope, ...Scope[]];
/**
 * Latch to Relay's adapter: the answer to the one outstanding lease_request (SEAM C1). The adapter sends nothing but lease_request, and closes the channel on any reply it rejects.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "LeaseReply".
 */
export type LeaseReply =
  | {
      type: "lease";
      request_id: Id;
      capabilities: Capabilities;
      lease_id: Id;
      expires_at_ms: Uint53;
      lease: Envelope;
    }
  | {
      type: "refused";
      request_id: Id;
      reason: LeaseRefusal;
    }
  | {
      type: "error";
      tag: ErrorTag;
      message?: ErrorText;
      supported?: Generations;
    };
/**
 * Why latch refused a lease_request, checked in this order: unavailable (latch cannot sign now, for example while locked), wrong_agent (fronted: agent present and not the channel's), revoked (fronted: the channel's agent session is revoked), not_granted (anything else about authority: on the direct path an unknown agent, a grant not eligible for direct issuance, a revoked or expired grant; on either path an expired grant, or an Identity or scope the grant does not cover). The direct path never answers wrong_agent or revoked, so a caller learns nothing about which agents exist.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "LeaseRefusal".
 */
export type LeaseRefusal = "unavailable" | "wrong_agent" | "revoked" | "not_granted";
/**
 * What a revoke cuts (SEAM C5).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "RevokeTarget".
 */
export type RevokeTarget =
  | {
      type: "lease";
      lease_id: Id;
    }
  | {
      type: "agent";
      agent: AgentName;
    }
  | {
      type: "identity";
      identity: IdentityName;
    }
  | {
      type: "device";
      kid: KeyId;
    };
/**
 * A SHA-256 digest, canonical unpadded base64url.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Sha256".
 */
export type Sha256 = string;

/**
 * The latch and Browser Relay seam, protocol generation seam/v1. This schema is the contract; docs/SEAM.md explains it. Profile: JSON Schema 2020-12; every object closed; every union a oneOf of objects tagged by a type const; optional means absent and null is never valid; every string and array bounded; integers at most 2^53 - 1; bytes are canonical unpadded base64url; every property is a $ref to a named definition except a union variant's type tag.
 */
export interface Seam {}
/**
 * What a site adapter read from the page before dispatch.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "AdapterEvidence".
 */
export interface AdapterEvidence {
  adapter: AdapterId;
  amount: MinorUnits;
  currency: Currency;
  destination?: Party;
  account?: Party;
}
/**
 * A person's single-use, signed answer to a gate. Carried as a signed envelope payload. Binds the epoch, ticket and expiry, and the adapter evidence when a site adapter read it; the relay host revalidates it immediately before dispatch.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Approval".
 */
export interface Approval {
  type: "approval";
  approval_id: Id;
  request_id: Id;
  decision_id: Id;
  operation_id: Id;
  origin: Origin;
  epoch: Uint53;
  ticket: Ticket;
  outcome: ApprovalOutcome;
  evidence?: AdapterEvidence;
  issued_at_ms: Uint53;
  expires_at_ms: Uint53;
}
/**
 * The allowlisted caller metadata the relay host forwards and records (SEAM C6, C7); every other _meta key is dropped. Needs seam.caller_meta. Job and card IDs join with a later capability, once Job Harness sends them.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "CallerMeta".
 */
export interface CallerMeta {
  "org.job-harness/acp-session"?: CallerTag;
}
/**
 * The provider's signed decision for one operation. Carried as a signed envelope payload. The relay host rejects it if any bound field differs from the operation it holds.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Decision".
 */
export interface Decision {
  type: "decision";
  decision_id: Id;
  operation_id: Id;
  origin: Origin;
  class: ConsequenceClass;
  epoch: Uint53;
  ticket?: Ticket;
  verdict: Verdict;
  issued_at_ms: Uint53;
  expires_at_ms: Uint53;
}
/**
 * The element an action acts on.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Target".
 */
export interface Target {
  role?: AriaRole;
  name?: AccessibleName;
}
/**
 * The provider's signed answer to a dispatch intent. Carried as a signed envelope payload. The relay host dispatches only on reserved, and only if operation_id, epoch and evidence match the intent it sent.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "DispatchAck".
 */
export interface DispatchAck {
  type: "dispatch_ack";
  operation_id: Id;
  epoch: Uint53;
  evidence: AdapterEvidence;
  outcome: DispatchOutcome;
  issued_at_ms: Uint53;
  expires_at_ms: Uint53;
}
/**
 * A signed message. sig is Ed25519 over the domain-separated signing input (SEAM Wire); payload is the exact signed bytes.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Envelope".
 */
export interface Envelope {
  payload_type: PayloadType;
  kid: KeyId;
  payload: Payload;
  sig: Signature;
}
/**
 * Which program speaks for this side.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Tool".
 */
export interface Tool {
  name: ToolName;
  version: ToolVersion;
}
/**
 * The provider's liveness signal, every 5 seconds. Carried as a signed envelope payload. It counts only for its channel, with a sequence number above the last one, and only when the relay host has applied the revocation log up to revocation_seq.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Heartbeat".
 */
export interface Heartbeat {
  type: "heartbeat";
  channel_id: Id;
  seq: Uint53;
  revocation_seq: Uint53;
  issued_at_ms: Uint53;
}
/**
 * The result of one operation. The relay host resends it until the provider acks it; the provider de-duplicates by operation_id.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Receipt".
 */
export interface Receipt {
  operation_id: Id;
  epoch: Uint53;
  seq: Uint53;
  outcome: ReceiptOutcome;
  approval_id?: Id;
  evidence?: AdapterEvidence;
  at_ms: Uint53;
  caller?: CallerMeta;
}
/**
 * Relay's adapter to latch: asks for a session lease delegated to the adapter's own session key (SEAM C1, lease channel). Fronted: on fd 3, which latch names with --lease-fd 3; agent is absent, because the channel is bound to one agent session. Direct: on the latch daemon's lease socket; agent names the agent from the adapter's launch config. At most one request is outstanding on a channel. Needs seam.lease.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "LeaseRequest".
 */
export interface LeaseRequest {
  type: "lease_request";
  generation: Generation;
  tool: Tool;
  capabilities: Capabilities;
  request_id: Id;
  session_key: PublicKey;
  agent?: AgentName;
  identities?: IdentityNames;
  scopes: Scopes;
}
/**
 * One entry in the provider's revocation log. Carried as a signed envelope payload. The relay host applies entries in sequence order: seq must be one more than the last it applied.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Revoke".
 */
export interface Revoke {
  type: "revoke";
  seq: Uint53;
  target: RevokeTarget;
  issued_at_ms: Uint53;
}
/**
 * A session lease: the provider delegates an agent's authority to one session key (SEAM C0, C1). Carried as a signed envelope payload.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SessionLease".
 */
export interface SessionLease {
  type: "session_lease";
  lease_id: Id;
  parent_lease_id?: Id;
  agent: AgentName;
  identities: IdentityNames;
  scopes: Scopes;
  session_key: PublicKey;
  issued_at_ms: Uint53;
  expires_at_ms: Uint53;
}
