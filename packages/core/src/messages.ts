import type { Messages } from './config.js';

export const DEFAULT_MESSAGES: Messages = {
  decision: '{actor} took action on {target} for violating {policies}.',
  appealHint: 'You can appeal this decision.',
  reportActioned: 'Thanks for your report. We reviewed {reported} and took action for violating {policies}.',
  reportDismissed: 'Thanks for your report. We reviewed {reported} and found it does not violate our guidelines.',
  appealAccepted: 'Your appeal was accepted and {target} has been restored.',
  appealRejected: 'Your appeal was reviewed and the original decision on {target} stands.',
  actorModerator: 'A moderator',
  actorAutomated: 'Our automated filters',
  noPolicy: 'our community guidelines',
  gateBlock: 'We did not publish {target}: it matches content that is not allowed.',
  gateHold: 'We are reviewing {target}; until then only you can see it.',
  released: 'We reviewed {target} and it is now visible.',
};

export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
}

/** "Spam", "Spam and Harassment", "Spam, Hate speech and Harassment". */
export function listNames(names: string[], fallback: string): string {
  const unique = [...new Set(names.filter(Boolean))];
  if (!unique.length) return fallback;
  if (unique.length === 1) return unique[0]!;
  return `${unique.slice(0, -1).join(', ')} and ${unique.at(-1)}`;
}
