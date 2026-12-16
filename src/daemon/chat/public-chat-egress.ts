import { ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import type { CommandPolicyLike } from '../types.js';
import { assessGeneralPublicSaySafety } from './public-chat-safety.js';

export interface PublicChatGuardPort {
  guardPublicSay?: (opts: { text: string; replyTo?: number | null }) => void;
}

export interface PublicChatEgressInput {
  text: unknown;
  policy?: CommandPolicyLike | null;
  sharedMemoryRecall?: PublicChatGuardPort | null;
  silent?: boolean;
  replyTo?: number | null;
  recordRateLimit?: boolean;
}

export interface PreparedPublicChat {
  allowed: boolean;
  text: string | null;
  reason?: string;
}

/**
 * Single final-egress policy, privacy, silence, and rate-limit gate shared across
 * MCP `say`, script `mc.say`, and proactive en-route proposals.
 * Never consumes rate limit when silenced or rejected by privacy/safety guards.
 */
export function prepareGuardedPublicChat(input: PublicChatEgressInput): PreparedPublicChat {
  if (input.silent === true) {
    return { allowed: false, text: null, reason: 'silent' };
  }
  const policy = input.policy;
  const previewText =
    typeof policy?.validatePlainChat === 'function'
      ? policy.validatePlainChat(input.text, { recordRateLimit: false })
      : String(input.text ?? '').trim();

  if (!previewText || previewText.startsWith('/')) {
    throw new ContractError(E.POLICY_DENIED, 'Public chat egress refuses empty or slash-command text.');
  }

  if (typeof input.sharedMemoryRecall?.guardPublicSay === 'function') {
    input.sharedMemoryRecall.guardPublicSay({ text: previewText, replyTo: input.replyTo ?? null });
  } else {
    const verdict = assessGeneralPublicSaySafety(previewText);
    if (!verdict.safe) {
      throw new ContractError(E.POLICY_DENIED, `Public chat blocked (${verdict.reason ?? verdict.category}).`);
    }
  }

  const safeText =
    input.recordRateLimit !== false && typeof policy?.validatePlainChat === 'function'
      ? policy.validatePlainChat(input.text)
      : previewText;
  return { allowed: true, text: safeText };
}
