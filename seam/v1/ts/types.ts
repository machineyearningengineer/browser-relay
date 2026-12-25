// Generated from seam/v1/seam.schema.json by scripts/seam/gen-ts.mjs. Do not edit.

/**
 * The target element's accessible name, truncated by the relay host after it redacts any URL in it as it redacts a descriptor's url. Never a field value.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "AccessibleName".
 */
export type AccessibleName = string;
/**
 * What the agent asks the driver to do: input it dispatches, or a read that returns page content (read, snapshot, screenshot). tab switches to a tab and close closes one.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ActionOp".
 */
export type ActionOp =
  | "click"
  | "key"
  | "type"
  | "fill"
  | "upload"
  | "navigate"
  | "scroll"
  | "tab"
  | "close"
  | "read"
  | "snapshot"
  | "screenshot";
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
 * A driver ticket the relay host issued. On a read or a page descriptor it authorizes nothing: it only ties the answer to the question.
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
 * A capability name. Unknown names are ignored; only the intersection of both lists is used. seam/v1 defines seam.core (agent connections, descriptors, decisions, approvals, receipts), seam.money (adapter evidence and spend), seam.provider (the provider channel), seam.pairing (SPAKE2+ pairing), seam.caller_meta (the caller field), seam.lease (the lease request), seam.passkey (agent-passkey approvals), seam.websocket (the relay host stops each new WebSocket until its origin is allowed) and seam.sync (login sync: the extension's frames to the relay host and the provider's member grants).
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
      /**
       * Present and true only on a WebSocket the relay host did not stop before it could connect. It may be open; the provider records it and sends no decision.
       */
      reported_only?: boolean;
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
 * What an observe connection may ask for: control status and its events. Neither returns page content; a read that does is an action.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "ObserveOp".
 */
export type ObserveOp = "status" | "events";
/**
 * Something the page does by itself. A WebSocket the relay host could not stop first carries reported_only.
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
export type PayloadType =
  | "session_lease"
  | "decision"
  | "approval"
  | "dispatch_ack"
  | "revoke"
  | "heartbeat"
  | "sync"
  | "sync_reply"
  | "member"
  | "passkey_approval";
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
 * Why a message was rejected. The prefix is the decoding stage that rejected it. The set is closed: a new tag arrives only with a new capability. seam.pairing adds auth.bad_share and auth.bad_confirmation; seam.provider adds meaning.wrong_channel, meaning.stale_sequence, meaning.sequence_gap, meaning.unknown_operation and meaning.approval_consumed; seam.lease uses meaning.unknown_operation; seam.sync uses meaning.unknown_operation and meaning.stale_sequence and adds meaning.not_in_recipe.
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
  | "meaning.approval_consumed"
  | "meaning.not_in_recipe";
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
 * What a connection may do: act (any operation, page reads included, each authorized under C3) or observe (status and events only, never page content).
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
      type: "member_request";
      request_id: Id;
      key: PublicKey;
      label: DeviceLabel;
    }
  | {
      type: "passkey_request";
      ceremony: PasskeyCeremony;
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
 * What the person called a paired device, shown when they approve or remove it.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "DeviceLabel".
 */
export type DeviceLabel = string;
/**
 * The site's WebAuthn challenge, 16 to 1024 bytes, canonical unpadded base64url.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "PasskeyChallenge".
 */
export type PasskeyChallenge = string;
/**
 * A WebAuthn relying party ID: a lowercase domain.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "RpId".
 */
export type RpId = string;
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
      type: "member";
      member: Envelope;
    }
  | {
      type: "passkey_approval";
      approval: Envelope;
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
 * A browser extension to its relay host, on the paired device connection (seam.sync).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SyncToHost".
 */
export type SyncToHost =
  | {
      type: "frame";
      frame: Envelope;
    }
  | {
      type: "error";
      tag: ErrorTag;
      message?: ErrorText;
    };
/**
 * A relay host to a paired browser extension (seam.sync).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SyncToExtension".
 */
export type SyncToExtension =
  | {
      type: "reply";
      reply: Envelope;
    }
  | {
      type: "error";
      tag: ErrorTag;
      message?: ErrorText;
    };
/**
 * A browser extension's sync frame for one site, the payload of a sync envelope signed by its device key (SEAM C2, P5). Every frame but state carries the device key's next sequence number and the device's logout count.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SyncFrame".
 */
export type SyncFrame =
  | {
      type: "jar";
      seq: SyncSeq;
      logouts: Uint53;
      site: SiteId;
      epoch: Uint53;
      recipe_version: RecipeVersion;
      sealing_key: X25519Key;
      exported_at_ms: Uint53;
      replace: Flag;
      sealed: SealedJar;
    }
  | {
      type: "logout";
      seq: SyncSeq;
      logouts: Uint53;
      site: SiteId;
    }
  | {
      type: "select";
      seq: SyncSeq;
      logouts: Uint53;
      site: SiteId;
      epoch: Uint53;
    }
  | {
      type: "delete";
      seq: SyncSeq;
      logouts: Uint53;
      site: SiteId;
      epoch: Uint53;
    }
  | {
      type: "state";
      nonce: Nonce;
    };
/**
 * A sync frame's sequence number, per device key: one more than the device key's previous frame. Starts at 1.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SyncSeq".
 */
export type SyncSeq = number;
/**
 * The site a checked-in recipe covers, as the recipe names it (SEAM C2).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SiteId".
 */
export type SiteId = string;
/**
 * A recipe's version. Versions start at 1 and only grow.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "RecipeVersion".
 */
export type RecipeVersion = number;
/**
 * A raw 32-byte X25519 public key, canonical unpadded base64url.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "X25519Key".
 */
export type X25519Key = string;
/**
 * A yes or no.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Flag".
 */
export type Flag = boolean;
/**
 * AEAD ciphertext with its 16-byte tag, at most 512 KiB, canonical unpadded base64url.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Ciphertext".
 */
export type Ciphertext = string;
/**
 * The relay host's answer to one sync frame, the payload of a sync_reply envelope signed by the host's key.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SyncReply".
 */
export type SyncReply =
  | {
      type: "outcome";
      key_id: KeyId;
      seq: SyncSeq;
      outcome: SyncOutcome;
      state: SyncState;
    }
  | {
      type: "state";
      key_id: KeyId;
      nonce: Nonce;
      state: SyncState;
    };
/**
 * The relay host's decision on a sync frame, in the order it checks (SEAM C2, P5): not_member (the key is paired but not granted, or removed; never for logout), logout, replay (the sequence number is not above the key's last, not for delete; or a jar's logout count is below the highest the key has sent in a logout), sync_off (not for delete), unavailable (the host could not admit an agent operation now), busy (an import of the site is being checked; not for select), stale_host_key, unknown_recipe (the host has no recipe for the site, or not the jar's version; not for delete), stale_epoch, select, delete, not_selected, expired (exported more than 24 hours ago), kept (a valid session stays; the person did not ask to replace it), import.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SyncOutcome".
 */
export type SyncOutcome =
  | "not_member"
  | "logout"
  | "replay"
  | "sync_off"
  | "unavailable"
  | "busy"
  | "stale_host_key"
  | "unknown_recipe"
  | "stale_epoch"
  | "select"
  | "delete"
  | "not_selected"
  | "expired"
  | "kept"
  | "import";
/**
 * The relay host's sync switch for the Identity.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SyncSwitch".
 */
export type SyncSwitch = "on" | "off";
/**
 * The device key as the relay host sees it: member (paired and granted), pending (paired, no grant yet) or removed (a device revoke applied).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Membership".
 */
export type Membership = "member" | "pending" | "removed";
/**
 * Every site with a recipe on the relay host, at most 256.
 *
 * @maxItems 256
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SiteStates".
 */
export type SiteStates = SiteState[];
/**
 * The origins whose storage the recipe covers, at most 8, each once.
 *
 * @minItems 1
 * @maxItems 8
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "RecipeOrigins".
 */
export type RecipeOrigins = [Origin, ...Origin[]];
/**
 * The cookies that hold the login, at most 64.
 *
 * @minItems 1
 * @maxItems 64
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "CookieSpecs".
 */
export type CookieSpecs = [CookieSpec, ...CookieSpec[]];
/**
 * A cookie name: an RFC 6265 token.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "CookieName".
 */
export type CookieName = string;
/**
 * A cookie's domain: a lowercase host, without a leading dot.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "CookieDomain".
 */
export type CookieDomain = string;
/**
 * A cookie path exactly as the browser stores it: starts with /, URL path characters without %, \ or a . or .. segment, so canonicalization never changes it.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "CookiePath".
 */
export type CookiePath = string;
/**
 * A schemeful site: https and a registrable domain, no port. In a site recipe it is always the recipe's own site.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SchemefulSite".
 */
export type SchemefulSite = string;
/**
 * A storage key, without control characters.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "StorageKey".
 */
export type StorageKey = string;
/**
 * The localStorage keys that hold the login, at most 64.
 *
 * @maxItems 64
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "LocalStorageKeys".
 */
export type LocalStorageKeys = LocalStorageKey[];
/**
 * An IndexedDB database or object store name, without control characters.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "StorageName".
 */
export type StorageName = string;
/**
 * The IndexedDB records that hold the login, at most 64.
 *
 * @maxItems 64
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "IndexedDbKeys".
 */
export type IndexedDbKeys = IndexedDbKey[];
/**
 * A file's path in the origin private file system: one to 16 names, each after a /. A name is never . or .., and holds no \ or control character.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "OpfsPath".
 */
export type OpfsPath = string;
/**
 * The origin private file system files that hold the login, at most 16.
 *
 * @maxItems 16
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "OpfsFiles".
 */
export type OpfsFiles = OpfsFile[];
/**
 * HTTP statuses, at most 8, each once.
 *
 * @minItems 1
 * @maxItems 8
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "HttpStatuses".
 */
export type HttpStatuses = [HttpStatus, ...HttpStatus[]];
/**
 * An HTTP status code.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "HttpStatus".
 */
export type HttpStatus = number;
/**
 * A URL path as the WHATWG URL standard serializes it: starts with /, no query, fragment, %, \ or . or .. segment, so no spelling of a dot segment can hide the path the browser reports.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "UrlPath".
 */
export type UrlPath = string;
/**
 * A cookie value: RFC 6265 cookie-octets.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "CookieValue".
 */
export type CookieValue = string;
/**
 * A cookie's SameSite attribute; unspecified when the cookie was set without one (Chrome's unspecified, which it treats as lax).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SameSite".
 */
export type SameSite = "strict" | "lax" | "none" | "unspecified";
/**
 * At most 64 cookies.
 *
 * @maxItems 64
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "JarCookies".
 */
export type JarCookies = JarCookie[];
/**
 * A stored value as text, at most 65536 code points.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "StorageValue".
 */
export type StorageValue = string;
/**
 * At most 64 localStorage items.
 *
 * @maxItems 64
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "JarLocalStorage".
 */
export type JarLocalStorage = JarLocalStorageItem[];
/**
 * At most 64 IndexedDB records.
 *
 * @maxItems 64
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "JarIndexedDb".
 */
export type JarIndexedDb = JarIndexedDbItem[];
/**
 * A file's bytes, at most 128 KiB, canonical unpadded base64url.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "FileBytes".
 */
export type FileBytes = string;
/**
 * At most 16 files.
 *
 * @maxItems 16
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "JarOpfs".
 */
export type JarOpfs = JarOpfsFile[];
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
 * One request a page made to sign in with an agent passkey (SEAM Passkeys and WebAuthn). browser_run and browser_request name it: another request with the same challenge, or one after a browser restart, is another ceremony. origin is the one the browser filled in, https at or below rp_id.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "PasskeyCeremony".
 */
export interface PasskeyCeremony {
  operation_id: Id;
  identity: IdentityName;
  lease_id: Id;
  epoch: Uint53;
  browser_run: Id;
  browser_request: Uint53;
  challenge: PasskeyChallenge;
  rp_id: RpId;
  origin: Origin;
  /**
   * A destination or account as the site adapter read it from the page.
   */
  account: string;
  /**
   * An opaque identifier assigned by the side that creates the object.
   */
  credential: string;
  /**
   * The site's request sets userVerification to required.
   */
  verification_required: boolean;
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
 * A login jar sealed to the relay host's current sealing key with HPKE (RFC 9180) in base mode: DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305. enc is the encapsulated key; ct is the sealed JarContents. The info string and the associated data are in SEAM Wire.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SealedJar".
 */
export interface SealedJar {
  enc: X25519Key;
  ct: Ciphertext;
}
/**
 * The relay host's sync state, as one device key may read it. state_seq grows with every change; an extension ignores a state older than the last it applied. locked means a strict install keeps sync off, so a locked state's sync is off; each site appears once in sites (both checked at the schema stage). last_seq is the highest sequence number the host has seen from this key, and logouts the highest logout count it has seen in a logout from it.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SyncState".
 */
export interface SyncState {
  state_seq: Uint53;
  sync: SyncSwitch;
  locked: Flag;
  sealing_key: X25519Key;
  membership: Membership;
  last_seq: Uint53;
  logouts: Uint53;
  sites: SiteStates;
}
/**
 * One site as the relay host holds it.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SiteState".
 */
export interface SiteState {
  site: SiteId;
  epoch: Uint53;
  selected: Flag;
  recipe_version: RecipeVersion;
}
/**
 * The provider's grant of membership to a device key the relay host asked about (SEAM C2, P5), the payload of a member envelope. Removal is a device revoke in the revocation log, and a grant never undoes it.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "Member".
 */
export interface Member {
  type: "member";
  key_id: KeyId;
  granted_at_ms: Uint53;
}
/**
 * A checked-in site recipe (SEAM C2): what holds the site's login, and how to tell logged in from logged out. Only a site with a recipe syncs. Storage the recipe does not name never leaves the browser, and a jar holding any is refused (meaning.not_in_recipe); a kind of storage the schema does not know is schema.invalid. site is the registrable domain (eTLD+1), checked in review. Every origin is https at or below site; every storage item is at one of origins; every cookie domain is the host of one of origins or a parent domain of one, at or below site and not an IP address for a domain cookie; a partitioned cookie's top-level site is site (meaning.not_in_recipe). localStorage, IndexedDB and OPFS items are the origin's first-party storage in a top-level context; partitioned (third-party) storage is never exported or imported. Each item appears once (schema.invalid).
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "SiteRecipe".
 */
export interface SiteRecipe {
  type: "site_recipe";
  site: SiteId;
  version: RecipeVersion;
  origins: RecipeOrigins;
  cookies: CookieSpecs;
  local_storage: LocalStorageKeys;
  indexed_db: IndexedDbKeys;
  opfs: OpfsFiles;
  logged_in: LoginCheck;
}
/**
 * A cookie by name, domain, host-only flag, path and partition. host_only is true for a cookie set without a Domain attribute, which only domain itself receives. partition_key is present only for a partitioned (CHIPS) cookie. A __Host- or __Host-Http- cookie (prefix in any case) is host-only at path /. A recipe names each cookie once.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "CookieSpec".
 */
export interface CookieSpec {
  name: CookieName;
  domain: CookieDomain;
  host_only: Flag;
  path: CookiePath;
  partition_key?: CookiePartition;
}
/**
 * A partitioned (CHIPS) cookie's partition, as Chrome's CookiePartitionKey gives it: the top-level site and whether the frame that set it had a cross-site ancestor. Two cookies that differ in either are different cookies.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "CookiePartition".
 */
export interface CookiePartition {
  top_level_site: SchemefulSite;
  has_cross_site_ancestor: Flag;
}
/**
 * One localStorage key at an origin.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "LocalStorageKey".
 */
export interface LocalStorageKey {
  origin: Origin;
  key: StorageKey;
}
/**
 * One IndexedDB record at an origin, by database, object store and key. key is the record's key as canonical JSON: a string, an integer or an array of those, with no whitespace and no escape it does not need (dates and binary keys are not supported). For a store with an inline key path, the importer extracts the key from the value at that path before it writes, and refuses the record unless a key is there and equals key; it never lets the store generate one.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "IndexedDbKey".
 */
export interface IndexedDbKey {
  origin: Origin;
  database: StorageName;
  store: StorageName;
  key: StorageKey;
}
/**
 * One file in an origin's private file system, by path.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "OpfsFile".
 */
export interface OpfsFile {
  origin: Origin;
  path: OpfsPath;
}
/**
 * How the relay host tells logged in from logged out after an import: it fetches url (at one of the recipe's origins) with the imported session; logged in means a status in status and, when signed_out_path is given, a final URL (after redirects) whose path is not exactly signed_out_path.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "LoginCheck".
 */
export interface LoginCheck {
  type: "fetch";
  url: Url;
  status: HttpStatuses;
  signed_out_path?: UrlPath;
}
/**
 * The plaintext a sealed jar carries (SealedJar), at most 524272 bytes (the 512 KiB ciphertext limit less the 16-byte tag; parse.too_large): the site's login as its recipe names it, never more. It holds at least one item, each once (schema.invalid); signing out is a logout frame, never an empty jar. The relay host checks every item against the recipe it holds for that site and version before it imports (meaning.not_in_recipe). Values are secret: they never appear in a message the agent reads, in logs, argv or audit events.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "JarContents".
 */
export interface JarContents {
  type: "jar_contents";
  site: SiteId;
  recipe_version: RecipeVersion;
  cookies: JarCookies;
  local_storage: JarLocalStorage;
  indexed_db: JarIndexedDb;
  opfs: JarOpfs;
}
/**
 * A cookie the recipe names, with its value and attributes. expires_at_ms is absent for a session cookie. A partitioned cookie, a SameSite=None cookie and a __Secure-, __Host-, __Http- or __Host-Http- cookie are secure; an __Http- or __Host-Http- cookie is HttpOnly; name and value together are at most 4096 bytes.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "JarCookie".
 */
export interface JarCookie {
  name: CookieName;
  domain: CookieDomain;
  host_only: Flag;
  path: CookiePath;
  partition_key?: CookiePartition;
  value: CookieValue;
  expires_at_ms?: Uint53;
  secure: Flag;
  http_only: Flag;
  same_site: SameSite;
}
/**
 * A localStorage key the recipe names, with its value.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "JarLocalStorageItem".
 */
export interface JarLocalStorageItem {
  origin: Origin;
  key: StorageKey;
  value: StorageValue;
}
/**
 * An IndexedDB record the recipe names, with its value as JSON text under the parse stage's rules (no fraction, exponent or lone surrogate). Values that are not JSON are not supported.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "JarIndexedDbItem".
 */
export interface JarIndexedDbItem {
  origin: Origin;
  database: StorageName;
  store: StorageName;
  key: StorageKey;
  value: StorageValue;
}
/**
 * An origin private file system file the recipe names, with its bytes.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "JarOpfsFile".
 */
export interface JarOpfsFile {
  origin: Origin;
  path: OpfsPath;
  content: FileBytes;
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
  /**
   * A non-negative integer that JavaScript represents exactly (at most 2^53 - 1). Larger values, such as money, are decimal strings.
   */
  parent_expires_at_ms?: number;
  /**
   * A non-negative integer that JavaScript represents exactly (at most 2^53 - 1). Larger values, such as money, are decimal strings.
   */
  revocation_seq?: number;
}
/**
 * A person's single-use, signed answer to a passkey_request (seam.passkey). Carried as a signed envelope payload. It repeats the whole ceremony the person was shown and names the lease's agent. The relay host durably marks approval_id used before it signs, so one approval gives at most one assertion.
 *
 * This interface was referenced by `Seam`'s JSON-Schema
 * via the `definition` "PasskeyApproval".
 */
export interface PasskeyApproval {
  type: "passkey_approval";
  approval_id: Id;
  agent: AgentName;
  ceremony: PasskeyCeremony;
  outcome: ApprovalOutcome;
  /**
   * A yes or no.
   */
  user_verified: boolean;
  issued_at_ms: Uint53;
  expires_at_ms: Uint53;
}
