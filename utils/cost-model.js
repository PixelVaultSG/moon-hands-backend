// ─── COST MODEL (v2.5.41) ───────────────────────────────────────
// Single source of truth for the rate card behind the per-clinic
// cost + margin numbers in the Telegram /costs report.
// Rates checked Dec 2026:
//  - 360dialog Regular: EUR 49 per WhatsApp number per month, zero
//    markup on Meta message fees.
//  - Meta SG per-message: utility US$0.0160, marketing US$0.0732.
//    Service (in-window) replies: first 1,000 per number per month free,
//    then billed at the utility rate. Bot replies count as service
//    messages since 1 Oct 2026.
//  - AI cost: per-reply spend is already estimated into daily_usage.cost
//    (USD) at the webhook; this model only converts currency.
// Tier prices come from middleware/plan-limits (single source of truth).

const { PLAN_CONFIGS } = require('../middleware/plan-limits');

const RATES = {
  EUR_SGD: 1.43,                 // Dec 2026 approx
  USD_SGD: 1.30,                 // Dec 2026 approx
  BSP_EUR_PER_NUMBER: 49,        // 360dialog Regular
  META_UTILITY_USD: 0.0160,      // SG utility template, per message
  META_SERVICE_USD: 0.0160,      // SG service reply past free allowance
  SERVICE_FREE_PER_NUMBER: 1000, // free in-window replies / number / month
};

function computeClinicCost({ plan, numbers = 1, serviceMessages = 0, utilityTemplates = 0, aiCostUsd = 0 }) {
  const revenueSgd = (PLAN_CONFIGS[plan] || PLAN_CONFIGS.basic).monthlyAmount;
  const bspSgd = numbers * RATES.BSP_EUR_PER_NUMBER * RATES.EUR_SGD;
  const billableService = Math.max(0, serviceMessages - numbers * RATES.SERVICE_FREE_PER_NUMBER);
  const waServiceSgd = billableService * RATES.META_SERVICE_USD * RATES.USD_SGD;
  const waUtilitySgd = utilityTemplates * RATES.META_UTILITY_USD * RATES.USD_SGD;
  const aiSgd = aiCostUsd * RATES.USD_SGD;
  const totalSgd = bspSgd + waServiceSgd + waUtilitySgd + aiSgd;
  const profitSgd = revenueSgd - totalSgd;
  const marginPct = revenueSgd > 0 ? Math.round((profitSgd / revenueSgd) * 100) : 0;
  return { revenueSgd, bspSgd, billableService, waServiceSgd, waUtilitySgd, aiSgd, totalSgd, profitSgd, marginPct };
}

module.exports = { RATES, computeClinicCost };
