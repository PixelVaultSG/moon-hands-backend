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
 * Build chat.completions params with the centralized model and, only for
 * gpt-6-family models, reasoning_effort: 'none'.
 * @param {object} extra — messages, temperature, max_tokens, functions, etc.
 */
function chatParams(extra = {}) {
  const model = getModel();
  return {
    model,
    ...(isGpt6(model) ? { reasoning_effort: 'none' } : {}),
    ...extra,
  };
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
