import type { AutomationLevel, RiskAssessment } from '../types.js';

/**
 * Minimum score at which a 'notify' account will be frozen automatically.
 * Deliberately conservative: freezing legitimate funds on a false positive
 * is the worst-case failure, so automated action requires very high
 * confidence. Everything below this still goes to a human.
 */
export const AUTO_FREEZE_CONFIDENCE = 95;

export type AutomationDecision =
  | 'none' // no enforcement action (low tier)
  | 'review' // create a pending flag for human approval
  | 'auto-freeze'; // enforce automatically, then notify

/**
 * Decide how a scored transaction should be handled given the account's
 * automation level. Manual accounts NEVER auto-freeze; notify accounts
 * auto-freeze only at very high confidence. Notification happens
 * regardless — automation removes the wait, never the transparency.
 */
export function decideAutomation(
  level: AutomationLevel,
  assessment: RiskAssessment,
): AutomationDecision {
  if (assessment.tier === 'low') return 'none';
  if (assessment.tier === 'medium') return 'review';

  // high tier
  if (level === 'notify' && assessment.score >= AUTO_FREEZE_CONFIDENCE) {
    return 'auto-freeze';
  }
  return 'review';
}
