import { ConversationSecurityMode } from '@patches/proto/es';
import type { JSX } from 'react';

/** Wire `security_mode` of a conversation (ADR 0020 §11: read from the wire, never assumed). */
export type ConversationSecurityModeValue = ConversationSecurityMode | undefined;

/**
 * Short mode label for surfaces where the API exposes `security_mode`
 * (conversation list rows, thread header).
 */
export function securityModeLabel(securityMode: ConversationSecurityModeValue): 'E2EE' | undefined {
  if (securityMode === ConversationSecurityMode.E2EE_V1) return 'E2EE';
  return undefined;
}

/**
 * The DM sentence for consent surfaces (registration, privacy settings). Conditional on
 * purpose: a node without a franking key offers no DMs (`E2eeCapabilityService`), and
 * registration is anonymous so it cannot ask — `GetE2eeCapability` requires a session.
 * ADR 0039: no plaintext fallback, and the metadata limit is stated.
 */
export function DmPrivacyStatement(): JSX.Element {
  return (
    <>
      Where this node offers direct messages, they are <strong>end-to-end encrypted</strong>: this
      node cannot read them, but it can see who you message and when. There is no unencrypted
      fallback.
    </>
  );
}
