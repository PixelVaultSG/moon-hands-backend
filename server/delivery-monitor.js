/**
 * server/delivery-monitor.js (v2.5.34, Ash)
 *
 * WhatsApp delivery-status monitor + Telegram remediation console.
 *
 * Why this exists (root cause of the silent-reminder arc, Nov 2026):
 * 360dialog ACCEPTS every send (HTTP 200, wamid issued), so our reminder
 * flags were set on acceptance. Meta then delivers status callbacks
 * (sent/delivered/read/failed) to the SAME clinic webhook — which we never
 * parsed. Every reminder to a patient whose 24h window had closed was
 * silently dropped (Meta error 131047) and looked successful in the DB.
 *
 * Design:
 *  - recordOutbound(): every send choke point registers its wamid here
 *    (ring buffer, 1000 entries) with phone, kind, full text, interactive
 *    payload, clientId.
 *  - processStatusCallbacks(): called from the WhatsApp webhook for every
 *    inbound payload; scans entry[].changes[].value.statuses[]. Only
 *    status='failed' acts — everything else is a deliberate no-op.
 *  - On failure: Telegram alert to admin with the failed text, the
 *    plain-English cause, and remediation buttons (Open chat / Retry / Ack).
 *  - handleRemediationCallback(): Telegram button actions. Retry re-sends
 *    via webhook.sendWhatsAppReply (lazy require — no load cycle).
 *
 * Honest limits: the rings are in-memory. After a Render restart the
 * remediation buttons expire (ctx gets a plain explanation) and failures
 * for pre-restart sends alert as "untracked". The alert TEXT always carries
 * the phone + cause, so manual remediation survives restarts.
 */

const MAX_RING = 1000;
const MAX_REMEDIATIONS = 200;

const outboundRing = new Map();   // wamid -> {phone, kind, text, interactive, clientId, clinicName, ts}
const remediations = new Map();   // remedId -> {phone, kind, text, interactive, clientId, clinicName, code, title, ts, state}

// Telegram MarkdownV2 escape set (same as telegram/change-requests.js)
const MD2 = /([_*\[\]()~`>#+\-=|{}.!\\])/g;
const esc = (s) => String(s ?? '').replace(MD2, '\\$1');

function recordOutbound(wamid, info = {}) {
  if (!wamid || wamid === 'unknown') return;
  if (outboundRing.size >= MAX_RING) {
    outboundRing.delete(outboundRing.keys().next().value);
  }
  outboundRing.set(wamid, {
    phone: info.phone || '',
    kind: info.kind || 'bot reply',
    text: typeof info.text === 'string' ? info.text.slice(0, 4096) : '',
    interactive: info.interactive || null,
    clientId: info.clientId || null,
    clinicName: info.clinicName || '',
    ts: Date.now()
  });
}

// Meta error codes -> plain English for clinic staff
function classifyError(code, title) {
  const c = String(code || '');
  if (c === '131047') return "patient's 24-hour window had closed. Only an approved template, or the patient messaging first, can reopen it";
  if (c === '131026') return 'this number is not reachable on WhatsApp';
  if (c === '130429') return 'Meta rate limit hit (too many messages too fast)';
  if (c === '131048') return 'Meta flagged this message as spam';
  if (c.startsWith('132')) return `template problem (Meta code ${c})`;
  return `Meta error ${c || 'unknown'}${title ? `: ${title}` : ''}`;
}

function extractStatuses(body) {
  const out = [];
  for (const entry of body?.entry || []) {
    for (const change of entry?.changes || []) {
      const statuses = change?.value?.statuses;
      if (Array.isArray(statuses)) out.push(...statuses);
    }
  }
  return out;
}

async function processStatusCallbacks(body, fallbackClientId = null, fallbackClinicName = null) {
  const statuses = extractStatuses(body);
  for (const st of statuses) {
    if (st.status !== 'failed') continue;
    try {
      await onDeliveryFailed(st, fallbackClientId, fallbackClinicName);
    } catch (e) {
      console.error('[DELIVERY] failure alert error:', e.message);
    }
  }
  return statuses.length;
}

async function onDeliveryFailed(st, fallbackClientId, fallbackClinicName) {
  const rec = outboundRing.get(st.id) || null;
  const phone = st.recipient_id || rec?.phone || '';
  const err = (Array.isArray(st.errors) && st.errors[0]) || {};
  const cause = classifyError(err.code, err.title);

  console.error(`[DELIVERY] ❌ FAILED to ${String(phone).slice(-4)} | ${rec?.kind || 'untracked'} | code=${err.code} ${err.title || ''}`);

  const remedId = Math.random().toString(36).slice(2, 10);
  const r = {
    phone,
    kind: rec?.kind || 'unknown message (sent before tracking, or server restarted)',
    text: rec?.text || '',
    interactive: rec?.interactive || null,
    clientId: rec?.clientId || fallbackClientId || null,
    clinicName: rec?.clinicName || fallbackClinicName || '',
    code: err.code,
    ts: Date.now(),
    state: 'open'
  };
  remediations.set(remedId, r);
  if (remediations.size > MAX_REMEDIATIONS) {
    remediations.delete(remediations.keys().next().value);
  }

  const when = new Date().toLocaleString('en-SG', { timeZone: 'Asia/Singapore' });
  const snippet = r.text.slice(0, 160);
  const text = [
    '⚠️ *WHATSAPP DELIVERY FAILED*',
    '',
    `🏥 Clinic: ${esc(r.clinicName || 'unknown')}`,
    `👤 Patient: \`${esc(phone || 'unknown')}\``,
    `📨 Message: ${esc(r.kind)}`,
    `❌ Cause: ${esc(cause)}`,
    snippet ? `📝 Text: _${esc(snippet)}_` : '',
    `🕐 ${esc(when)} SGT`
  ].filter(l => l !== '').join('\n');

  const buttons = [];
  if (phone) buttons.push({ text: '💬 Open chat', url: `https://wa.me/${String(phone).replace(/\D/g, '')}` });
  // v2.5.37: no Retry button when there is nothing to resend — untracked
  // failures (pre-restart sends) carry neither text nor interactive, and
  // Retry would literally re-send the placeholder "(interactive message)".
  if (r.text || r.interactive) buttons.push({ text: '🔁 Retry', callback_data: `remed:retry:${remedId}` });
  buttons.push({ text: '✅ Ack', callback_data: `remed:ack:${remedId}` });

  await sendTelegram(text, { inline_keyboard: [buttons] });
}

// Injectable for the harness; production path uses change-requests' admin sender.
let _testSend = null;
function _setSenderForTests(fn) { _testSend = fn; }

async function sendTelegram(text, replyMarkup) {
  if (_testSend) return _testSend(text, replyMarkup);
  const { sendAdminMessage } = require('../telegram/change-requests');
  return sendAdminMessage(text, replyMarkup);
}

async function handleRemediationCallback(ctx, action, id) {
  const r = remediations.get(id);
  if (!r) {
    await ctx.answerCbQuery('This alert expired (server restarted). Use the details in the message above.').catch(() => {});
    return;
  }

  if (action === 'ack') {
    r.state = 'acked';
    await ctx.answerCbQuery('Marked as handled').catch(() => {});
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx.reply(`✅ Delivery failure acknowledged by ${ctx.from?.first_name || 'admin'}. Patient ${r.phone}, ${r.kind}.`).catch(() => {});
    return;
  }

  if (action === 'retry') {
    if (r.state === 'retried_ok') {
      await ctx.answerCbQuery('Already resent successfully').catch(() => {});
      return;
    }
    if (!r.phone) {
      await ctx.answerCbQuery('No patient number on this alert, cannot retry').catch(() => {});
      return;
    }
    await ctx.answerCbQuery('Retrying send...').catch(() => {});
    // Lazy require: webhook.js already requires us at load time.
    const { sendWhatsAppReply } = require('./webhook');
    // sendWhatsAppReply validates text is non-empty even for interactive
    // payloads; the placeholder is never sent when interactive is set.
    const result = await sendWhatsAppReply(r.phone, r.text || '(interactive message)', null, r.interactive, r.clientId, `${r.kind} (manual retry)`);
    if (result?.success) {
      r.state = 'retried_ok';
      await ctx.reply(`🔁 Retry ACCEPTED by WhatsApp for ${r.phone} (${r.kind}). Acceptance is not delivery — if it fails again, a fresh alert will land here.`).catch(() => {});
    } else {
      r.state = 'retried_failed';
      await ctx.reply(`❌ Retry rejected at send for ${r.phone}: ${result?.error || 'unknown'}. If the patient's 24h window is closed, only an approved template or the patient messaging first will work.`).catch(() => {});
    }
    return;
  }

  await ctx.answerCbQuery('Unknown action').catch(() => {});
}

module.exports = {
  recordOutbound,
  processStatusCallbacks,
  handleRemediationCallback,
  classifyError,
  extractStatuses,
  _setSenderForTests,
  _rings: { outboundRing, remediations }
};
