/**
 * utils/whatsapp-templates.js (v2.5.35, Ash)
 *
 * Meta template management + send path for 360dialog channels.
 *
 * Why: free-form proactive sends only reach patients inside the 24h
 * customer-service window. Approved UTILITY templates reach quiet patients
 * outside the window (per-message Meta fee), and their quick-reply button
 * taps count as patient inbound, which REOPENS the window for 24h.
 *
 * Per-clinic note (Ash Q): templates live in the WABA (phone number)
 * namespace. Every clinic's number needs its own copies — submission is a
 * best-effort API call at onboarding approval, approval itself is automated
 * (minutes to hours). Same names/text everywhere; clinic specifics flow
 * through {{variables}}, which never need re-approval.
 *
 * The approval cache + sendTemplate fallback keep the demo WABA and every
 * future clinic on the same rule: template if APPROVED and window closed,
 * free-form otherwise. A free-form drop is caught by the delivery monitor.
 */

const D360_ENDPOINTS = [
  'https://waba-v2.360dialog.io/messages',
  'https://waba.360dialog.io/messages'
];

const TEMPLATE_ENDPOINT = 'https://waba-v2.360dialog.io/v1/configs/templates';

// NOTE: quick-reply buttons are REJECTED on UTILITY templates by Meta
// (subcode 2388405, verified live 2026-12-02). Marketing category would allow
// them but costs more per message and hits Meta's marketing frequency caps.
// So instructions live in the body text: any typed reply (CONFIRM,
// RESCHEDULE, BOOK) is patient inbound and reopens the 24h window, and it
// flows through the normal router - no special payload handling needed.
const TEMPLATE_DEFS = [
  {
    name: 'mh_appt_reminder',
    category: 'UTILITY',
    language: 'en',
    // {{1}} name {{2}} service {{3}} clinic {{4}} date {{5}} time
    body: 'Hi {{1}}, a friendly reminder of your {{2}} appointment at {{3}} on {{4}} at {{5}}. Reply CONFIRM to keep your slot, or RESCHEDULE if you need a different time.',
    example: ['Sarah', 'chiropractic adjustment', 'Spine & Co', 'Tuesday, 9 December', '3:00 PM'],
    buttons: []
  },
  {
    name: 'mh_appt_today',
    category: 'UTILITY',
    language: 'en',
    // {{1}} name {{2}} service {{3}} clinic {{4}} time
    body: 'Hi {{1}}, your {{2}} appointment at {{3}} is today at {{4}}. See you soon!',
    example: ['Sarah', 'chiropractic adjustment', 'Spine & Co', '3:00 PM'],
    buttons: []
  },
  {
    name: 'mh_post_visit',
    category: 'UTILITY',
    language: 'en',
    // {{1}} name {{2}} clinic
    body: "Hi {{1}}, thank you for visiting {{2}}. We hope you're feeling well. If you'd like to schedule your next visit, just reply here and we'll take care of it.",
    example: ['Sarah', 'Spine & Co'],
    buttons: []
  }
];

function paramCount(name) {
  const def = TEMPLATE_DEFS.find(t => t.name === name);
  return def ? def.example.length : 0;
}

// ─── Submission (idempotent: existing template of same name is skipped) ───

async function submitTemplates(apiKey) {
  const results = [];
  let existing = [];
  try {
    const listResp = await fetch(TEMPLATE_ENDPOINT, { headers: { 'D360-API-KEY': apiKey } });
    if (listResp.ok) {
      const data = await listResp.json();
      existing = (data.waba_templates || []).map(t => t.name);
    }
  } catch (e) {
    console.warn('[TEMPLATES] list failed:', e.message);
  }

  for (const def of TEMPLATE_DEFS) {
    if (existing.includes(def.name)) {
      results.push({ name: def.name, status: 'already_exists' });
      continue;
    }
    const components = [{
      type: 'BODY',
      text: def.body,
      example: { body_text: [def.example] }
    }];
    if (def.buttons.length > 0) {
      components.push({ type: 'BUTTONS', buttons: def.buttons });
    }
    try {
      const resp = await fetch(TEMPLATE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'D360-API-KEY': apiKey },
        body: JSON.stringify({
          name: def.name,
          category: def.category,
          language: def.language,
          components
        })
      });
      const text = await resp.text();
      results.push({ name: def.name, http: resp.status, status: resp.ok ? 'submitted' : 'error', detail: text.slice(0, 300) });
      console.log(`[TEMPLATES] submit ${def.name}: HTTP ${resp.status}`);
    } catch (e) {
      results.push({ name: def.name, status: 'error', detail: e.message });
      console.error('[TEMPLATES] submit error:', e.message);
    }
  }
  return results;
}

// ─── Approval status cache (per API key, 10 min) ───

const approvalCache = new Map(); // apiKey -> { at, approved: Set<string> }

async function getApprovedTemplates(apiKey) {
  const cached = approvalCache.get(apiKey);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.approved;
  const approved = new Set();
  try {
    const resp = await fetch(TEMPLATE_ENDPOINT, { headers: { 'D360-API-KEY': apiKey } });
    if (resp.ok) {
      const data = await resp.json();
      for (const t of data.waba_templates || []) {
        if (String(t.status).toUpperCase() === 'APPROVED') approved.add(t.name);
      }
    }
  } catch (e) {
    console.warn('[TEMPLATES] status poll failed:', e.message);
  }
  approvalCache.set(apiKey, { at: Date.now(), approved });
  return approved;
}

// ─── Send ───

async function sendTemplate(phoneNumber, templateName, params, apiKey, meta = {}) {
  const key = apiKey || process.env.D360_API_KEY;
  if (!key) return false;
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phoneNumber,
    type: 'template',
    template: {
      name: templateName,
      language: { code: 'en' },
      components: [{
        type: 'body',
        parameters: params.map(p => ({ type: 'text', text: String(p).slice(0, 1000) }))
      }]
    }
  };
  for (const endpoint of D360_ENDPOINTS) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'D360-Api-Key': key },
        body: JSON.stringify(payload)
      });
      if (response.ok) {
        try {
          const d = await response.json();
          require('../server/delivery-monitor').recordOutbound(d?.messages?.[0]?.id, {
            phone: phoneNumber,
            kind: meta.kind || `${templateName} (template)`,
            text: `[template ${templateName}] ${params.join(' | ')}`,
            clientId: meta.clientId || null
          });
        } catch (e) { /* telemetry only */ }
        console.log(`[TEMPLATES] ${templateName} sent via ${endpoint.split('/')[2]}`);
        return true;
      }
      const errorText = await response.text();
      console.warn(`[TEMPLATES] ${endpoint} failed: ${response.status} ${errorText.substring(0, 150)}`);
    } catch (err) {
      console.warn(`[TEMPLATES] ${endpoint} error: ${err.message}`);
    }
  }
  return false;
}

module.exports = {
  TEMPLATE_DEFS,
  paramCount,
  submitTemplates,
  getApprovedTemplates,
  sendTemplate
};
