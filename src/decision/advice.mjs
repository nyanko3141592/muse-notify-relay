import policy from './constraints.json' with { type: 'json' };
import { currentLimits, quotaFor } from './quota.mjs';

function present(value) {
  return typeof value === 'string' ? Boolean(value.trim()) :
    Array.isArray(value) && value.length > 0 && value.every(present);
}

const action = new RegExp(policy.irreversible, 'iu');
export function checkActions(warnings, text) {
  if (action.test(text) && !warnings.includes('irreversible:review')) warnings.push('irreversible:review');
}

export function advise(input, now = Date.now(), sample = currentLimits(now)) {
  const warnings = [];
  const classification = typeof input.classification === 'string' && Object.hasOwn(policy.classification, input.classification)
    ? input.classification : 'unknown';
  const externalEligible = policy.classification[classification].externalEligible && input.externalAllowed === true;
  if (classification === 'unknown') warnings.push('classification:confirm');
  if (!externalEligible) warnings.push('external:local_only');
  for (const field of policy.required) {
    if (!present(input[field])) warnings.push(field + ':missing');
  }
  checkActions(warnings, [input.request, input.decision].join(' '));
  const role = input.role ?? 'general';
  if (!input.role) warnings.push('role:confirm');
  const exception = policy.exceptions.find(e => [e.project, ...e.aliases].some(id =>
    [input.project, input.workspace].some(value => typeof value === 'string' && value.trim().toLowerCase() === id.toLowerCase())));
  const chain = exception?.chain ?? (typeof role === 'string' && Object.hasOwn(policy.roles, role) ? policy.roles[role] : []);
  const quotas = {};
  const excluded = {};
  const candidates = [];
  const today = new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
  const attempt = input.attempt;
  let hold = null;
  if (attempt != null) {
    const action = Object.hasOwn(policy.attempts, attempt.status) ? policy.attempts[attempt.status] : 'reconcile';
    if (action !== 'exclude' || !Object.hasOwn(policy.lanes, attempt.lane)) {
      hold = action === 'exclude' ? 'reconcile' : action;
    }
  }
  for (const name of chain) {
    const rule = policy.lanes[name];
    quotas[name] = quotaFor(rule, sample, now);
    if (rule.classification && classification !== rule.classification) excluded[name] = 'personal_only';
    else if (rule.validThrough && today > rule.validThrough) excluded[name] = 'expired';
    else if (rule.maxItems && input.items > rule.maxItems) excluded[name] = 'item_limit';
    else if (quotas[name].state === 'exhausted') excluded[name] = 'exhausted';
    else if (!hold && attempt?.lane === name) excluded[name] = 'failed_to_start';
    else candidates.push(name);
  }
  if (!candidates.length) hold ??= exception?.exhausted ?? 'manual_review';
  const selected = input.provider || input.model
    ? Object.keys(policy.lanes).find(name => {
        const rule = policy.lanes[name];
        return rule.provider === input.provider && new RegExp(rule.model, 'i').test(input.model);
      }) ?? 'unrecognized'
    : input.selectedLane;
  if (policy.forbiddenProviders.includes(input.provider)) warnings.push('lane:forbidden_provider');
  else if (selected === 'unrecognized') warnings.push('lane:unverified');
  else if (selected && !candidates.includes(selected)) warnings.push('lane:ineligible');
  const recommendedLane = hold ? null : candidates[0];
  const target = policy.lanes[selected && candidates.includes(selected) ? selected : recommendedLane];
  if (target?.maxItems && (!Number.isSafeInteger(input.items) || input.items < 0)) warnings.push('items:confirm');
  for (const key of target?.requires ?? []) {
    if (input[key] !== true) warnings.push(key + ':confirm');
  }
  return { version: policy.version, mode: policy.mode, externalEligible, recommendedLane,
    candidates, excluded, quotas, hold, warnings };
}
