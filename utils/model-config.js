/**
 * Moon Hands — Central OpenAI model config (v2.5.45)
 *
 * GPT-4o mini retires 2027-01-14 (OpenAI email, 17 Dec 2026). Every model
 * call in the system reads its model from here, so the migration to
 * GPT-6 Luna is an env flip (OPENAI_MODEL), not a code change, and rollback
 * is removing the var.
 *
 * GPT-6 Luna notes (OpenAI migration guide, Dec 2026):
 * - Chat Completions function calling requires reasoning_effort: 'none'.
 * - The 4.x series REJECTS reasoning_effort as an unknown parameter, so the
 *   param is emitted only for gpt-6-family models.
 * - Luna runs hotter/slower at the default (medium) effort; 'none' is the
 *   recommended starting point for GPT-4.x migrations.
 */

const DEFAULT_MODEL = 'gpt-4o-mini';

// Scoped per-call override for the model-eval endpoint. Awaiting OpenAI
// inside withModel keeps the window tiny; in the worst case a concurrent
// patient message is answered by the candidate model, which is exactly what
// the eval exists to validate.
let evalModelOverride = null;

function getModel() {
  return (evalModelOverride || process.env.OPENAI_MODEL || DEFAULT_MODEL).trim();
}

async function withModel(model, fn) {
  evalModelOverride = model;
  try {
    return await fn();
  } finally {
    evalModelOverride = null;
  }
}

function isGpt6(model) {
  return /^gpt-6/i.test(model || getModel());
}

/**
 * Build chat.completions params with the centralized model, normalized for
 * the model family:
 * - gpt-6: reasoning_effort 'none' (function calling requires it), and
 *   max_tokens renamed to max_completion_tokens (Luna 400s on max_tokens,
 *   proven by the first eval run 17 Dec 2026).
 * - gpt-6: temperature dropped (GPT-6 reasoning models reject non-default
 *   sampling params, same constraint family as gpt-5/o-series). Classifier
 *   and translation stay effectively deterministic: the output contract is
 *   a category name or a strict translation, not prose variety.
 * - 4.x: params passed through untouched (it rejects reasoning_effort and
 *   max_completion_tokens as unknown).
 * @param {object} extra — messages, temperature, max_tokens, functions, etc.
 */
function chatParams(extra = {}) {
  const model = getModel();
  const params = { model, ...extra };
  if (isGpt6(model)) {
    params.reasoning_effort = 'none';
    if ('max_tokens' in params) {
      params.max_completion_tokens = params.max_tokens;
      delete params.max_tokens;
    }
    delete params.temperature;
  }
  return params;
}

/**
 * Rough per-reply AI cost estimate (USD) feeding daily_usage.cost, /usage
 * and /costs. 4o-mini: $0.15/$0.60 per 1M tokens in/out; Luna: $0.10/$0.50.
 * This is an estimate, not a meter — keep it honest, not exact.
 */
function estimateReplyCost(estimatedTokens) {
  const g6 = isGpt6();
  const base = g6 ? 0.004 : 0.005;
  const per1k = g6 ? 0.0025 : 0.003;
  return base + (estimatedTokens / 1000) * per1k;
}

module.exports = { DEFAULT_MODEL, getModel, withModel, isGpt6, chatParams, estimateReplyCost };
