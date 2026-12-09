/**
 * Moon Hands - Appointment Reminder System
 * 
 * Cron jobs that run every 15 minutes:
 *   1. Send 24-hour reminder (if booking_reminder_24h enabled)
 *   2. Send 1-hour reminder (if booking_reminder_1h enabled)
 *   3. Send 48-hour follow-up (if booking_followup_48h enabled)
 * 
 * Uses 360dialog to send WhatsApp messages
 */

const db = require('../supabase/client');
const { resolveD360ApiKey } = require('../utils/d360-keys'); // v2.5.6 (F1): per-clinic outbound keys
const { polishPatientText, polishInteractivePayload } = require('../utils/text-polish'); // v2.5.33: no em-dashes reach patients

// v2.5.15 (F4): Invariant 7 — asleep clinics send NOTHING. client_configs
// rows persist when a clinic sleeps, so toggle-based recipient lists still
// include them; filter to status='active' before messaging their patients.
// Fail-closed: if the filter query itself errors, skip the cycle — a missed
// reminder retries next run; a message from a sleeping clinic does not unsend.
async function filterActiveClientIds(clientIds) {
  if (!clientIds || clientIds.length === 0) return [];
  const { data: active, error } = await db.supabase
    .from('clients')
    .select('id')
    .in('id', clientIds)
    .eq('status', 'active');
  if (error) {
    console.error('[REMINDERS] active-clinic filter failed:', error.message);
    return [];
  }
  return (active || []).map(c => c.id);
}

const REMINDER_MESSAGES = {
  '24h': (name, treatment, date, time) => 
    `Hi ${name}! This is a friendly reminder about your upcoming appointment:\n\n` +
    `Treatment: ${treatment}\n` +
    `Date: ${date}\n` +
    `Time: ${time}\n\n` +
    `Please arrive 10 minutes early. If you need to reschedule, reply to this message or call us. See you soon!`,

  '1h': (name, treatment, time) =>
    `Hi ${name}! Your ${treatment} appointment is in 1 hour at ${time}. ` +
    `Please make your way to the clinic. See you soon!`,

  'followup': (name, treatment, aftercare) =>
    `Hi ${name}! Thank you for visiting us for your ${treatment} treatment. ` +
    `We hope you had a great experience. If you have any questions about aftercare, feel free to reply here. ` +
    `We'd love to see you again soon!` +
    // v2.2.8: clinics write aftercare_instructions at onboarding — patients
    // actually receive them now (was collected and never sent).
    (Array.isArray(aftercare) && aftercare.length > 0
      ? `\n\nAftercare notes from the clinic:\n${aftercare.slice(0, 6).map(a => `• ${a}`).join('\n')}`
      : (typeof aftercare === 'string' && aftercare.trim()
        ? `\n\nAftercare notes from the clinic:\n${aftercare.trim().slice(0, 600)}`
        : '')),

  'approval': (name, treatment, date, time) =>
    `Hi ${name}! Your ${treatment} appointment for ${date} at ${time} has been confirmed. ` +
    `Please arrive 10 minutes early. If you need to reschedule, reply here. See you soon!`
};

// ─── SEND WHATSAPP MESSAGE VIA 360DIALOG ─────────────────────────

// ─── SEND WHATSAPP MESSAGE VIA 360DIALOG ─────────────────────────
// Tries endpoints in order: v2 → waba → sandbox (same as webhook.js)
// Uses /messages path (not /v1/messages) per 360dialog docs.

const D360_ENDPOINTS = [
  'https://waba-v2.360dialog.io/messages',
  'https://waba.360dialog.io/messages',
  'https://waba-sandbox.360dialog.io/messages'
];

async function sendWhatsAppMessage(phoneNumber, message, apiKey, meta = {}) {
  const key = apiKey || process.env.D360_API_KEY;
  if (!key) {
    console.error('[REMINDER] No D360_API_KEY available');
    return false;
  }
  message = polishPatientText(message); // v2.5.33

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phoneNumber,
    type: 'text',
    text: { body: message }
  };

  for (const endpoint of D360_ENDPOINTS) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'D360-Api-Key': key
        },
        body: JSON.stringify(payload)
      });

      if (response.ok) {
        // v2.5.34: register wamid so a 'failed' status callback matches this message
        try {
          const d = await response.json();
          require('../server/delivery-monitor').recordOutbound(d?.messages?.[0]?.id, { phone: phoneNumber, kind: meta.kind || 'reminder', text: message, clientId: meta.clientId || null });
        } catch (e) { /* telemetry only */ }
        console.log(`[REMINDER] Sent via ${endpoint.split('/')[2]}`);
        return true;
      }

      const errorText = await response.text();
      console.warn(`[REMINDER] ${endpoint} failed: ${response.status} ${errorText.substring(0, 100)}`);
    } catch (err) {
      console.warn(`[REMINDER] ${endpoint} error: ${err.message}`);
    }
  }

  console.error('[REMINDER] All endpoints failed');
  return false;
}

// v2.3.3: interactive (button/CTA) sender — same multi-endpoint D360 pattern.
// Used for the post-approval "Add to Calendar" CTA.
async function sendWhatsAppInteractive(phoneNumber, interactivePayload, apiKey, meta = {}) {
  const key = apiKey || process.env.D360_API_KEY;
  if (!key) {
    console.error('[REMINDER] No D360_API_KEY available');
    return false;
  }
  interactivePayload = polishInteractivePayload(interactivePayload); // v2.5.33

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phoneNumber,
    type: 'interactive',
    interactive: interactivePayload.interactive
  };

  for (const endpoint of D360_ENDPOINTS) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'D360-Api-Key': key
        },
        body: JSON.stringify(payload)
      });

      if (response.ok) {
        // v2.5.34: register wamid so a 'failed' status callback matches this message
        try {
          const d = await response.json();
          require('../server/delivery-monitor').recordOutbound(d?.messages?.[0]?.id, { phone: phoneNumber, kind: meta.kind || 'reminder (interactive)', interactive: interactivePayload, clientId: meta.clientId || null });
        } catch (e) { /* telemetry only */ }
        console.log(`[REMINDER] Interactive sent via ${endpoint.split('/')[2]}`);
        return true;
      }

      const errorText = await response.text();
      console.warn(`[REMINDER] ${endpoint} interactive failed: ${response.status} ${errorText.substring(0, 100)}`);
    } catch (err) {
      console.warn(`[REMINDER] ${endpoint} interactive error: ${err.message}`);
    }
  }

  console.error('[REMINDER] All endpoints failed (interactive)');
  return false;
}

// ─── SG TIME HELPERS (v2.2.6) ────────────────────────────────────
// The Render server runs in UTC; appointments live in Asia/Singapore.
// All reminder math MUST be SG — UTC math fired the 1h reminder 7 hours
// LATE in prod (2026-10-29: "in 1 hour at 13:00" arrived 19:51 SG) and
// the 24h reminder at 00:06 SG on the appointment day itself.
// Canonical SG clock lives in utils/date-helpers (v2.2.7) — re-exported
// below so existing callers/tests keep working.
const { sgNowParts, formatDateStrDisplay, normalizeTimeStr } = require('../utils/date-helpers');

// 45–75 minute lookahead that survives midnight (00:15 appointment at
// 23:15 is +60 min, not −1380).
function inOneHourWindow(aptTime, nowMinutes) {
  const aptMinutes = minutesFromTime(aptTime);
  if (aptMinutes === null || isNaN(aptMinutes)) return false;
  const diff = (((aptMinutes - nowMinutes) % 1440) + 1440) % 1440;
  return diff >= 45 && diff <= 75;
}

// Never WhatsApp patients in the middle of the night.
const SEND_WINDOW = { startHour: 8, endHour: 21 }; // SG
function inSendWindow(nowHour) {
  return nowHour >= SEND_WINDOW.startHour && nowHour < SEND_WINDOW.endHour;
}

// ─── 24-HOUR REMINDERS ────────────────────────────────────────────

async function send24hReminders() {
  const sg = sgNowParts();
  if (!inSendWindow(sg.nowHour)) return; // business hours only (SG)
  const dateStr = sg.tomorrowStr;

  // Get all clients with reminder_24h enabled
  const { data: configs } = await db.supabase
    .from('client_configs')
    .select('client_id, booking_reminder_24h')
    .eq('booking_reminder_24h', true);

  if (!configs || configs.length === 0) return;

  const clientIds = await filterActiveClientIds(configs.map(c => c.client_id)); // v2.5.15 (F4)
  if (clientIds.length === 0) return;

  // Get appointments for tomorrow
  const { data: appointments } = await db.supabase
    .from('appointments')
    .select('*')
    .in('client_id', clientIds)
    .eq('appointment_date', dateStr)
    .eq('status', 'confirmed')
    .eq('reminder_24h_sent', false)

  if (!appointments || appointments.length === 0) return;

  // v2.5.35: clinic names for template parameters
  const { data: clinics24 } = await db.supabase.from('clients').select('id, name').in('id', clientIds);
  const clinicName24 = Object.fromEntries((clinics24 || []).map(c => [c.id, c.name]));

  for (const apt of appointments) {
    // v2.5.39: format date + time — patients were shown raw
    // "Date: 2026-12-08" / "Time: 12:00:00" (template + 1h paths were
    // already formatted).
    const message = REMINDER_MESSAGES['24h'](
      apt.customer_name,
      apt.service,
      formatDateStrDisplay(apt.appointment_date),
      normalizeTimeStr(apt.appointment_time)
    );

    const sent = await sendReminderSmart(
      apt.customer_phone,
      message,
      'mh_appt_reminder',
      [apt.customer_name || 'there', apt.service || 'appointment', clinicName24[apt.client_id] || 'the clinic', formatDateStrDisplay(apt.appointment_date), normalizeTimeStr(apt.appointment_time)],
      await resolveD360ApiKey(apt.client_id), // v2.5.6 (F1): send from the clinic's own number
      { kind: '24h reminder', clientId: apt.client_id } // v2.5.34: delivery-failure attribution
    );

    if (sent) {
      await db.supabase
        .from('appointments')
        .update({ reminder_24h_sent: true })
        .eq('id', apt.id);
    }
  }

  console.log(`[REMINDERS] Sent ${appointments.length} 24h reminders`);
}

// ─── 1-HOUR REMINDERS ─────────────────────────────────────────────

async function send1hReminders() {
  const sg = sgNowParts();
  const dateStr = sg.oneHourDateStr;

  const { data: configs } = await db.supabase
    .from('client_configs')
    .select('client_id, booking_reminder_1h')
    .eq('booking_reminder_1h', true);

  if (!configs || configs.length === 0) return;

  const clientIds = await filterActiveClientIds(configs.map(c => c.client_id)); // v2.5.15 (F4)
  if (clientIds.length === 0) return;

  // Get appointments ~1 hour from now (within 15 min window)
  const { data: appointments } = await db.supabase
    .from('appointments')
    .select('*')
    .in('client_id', clientIds)
    .eq('appointment_date', dateStr)
    .eq('status', 'confirmed')
    .eq('reminder_1h_sent', false)

  if (!appointments) return;

  // Filter to appointments within 45-75 minutes from now (SG clock)
  const targetApts = appointments.filter(apt => inOneHourWindow(apt.appointment_time, sg.nowMinutes));

  // v2.5.35: clinic names for template parameters
  const { data: clinics1h } = await db.supabase.from('clients').select('id, name').in('id', clientIds);
  const clinicName1h = Object.fromEntries((clinics1h || []).map(c => [c.id, c.name]));

  for (const apt of targetApts) {
    const message = REMINDER_MESSAGES['1h'](
      apt.customer_name,
      apt.service,
      normalizeTimeStr(apt.appointment_time)
    );

    const sent = await sendReminderSmart(
      apt.customer_phone,
      message,
      'mh_appt_today',
      [apt.customer_name || 'there', apt.service || 'appointment', clinicName1h[apt.client_id] || 'the clinic', normalizeTimeStr(apt.appointment_time)],
      await resolveD360ApiKey(apt.client_id), // v2.5.6 (F1)
      { kind: '1h reminder', clientId: apt.client_id } // v2.5.34: delivery-failure attribution
    );

    if (sent) {
      await db.supabase
        .from('appointments')
        .update({ reminder_1h_sent: true })
        .eq('id', apt.id);
    }
  }

  console.log(`[REMINDERS] Sent ${targetApts.length} 1h reminders`);
}

// ─── 48-HOUR FOLLOW-UP ────────────────────────────────────────────

async function send48hFollowups() {
  const sg = sgNowParts();
  if (!inSendWindow(sg.nowHour)) return; // business hours only (SG)
  const dateStr = sg.twoDaysAgoStr;

  const { data: configs } = await db.supabase
    .from('client_configs')
    .select('client_id, booking_followup_48h, aftercare_instructions')
    .eq('booking_followup_48h', true);

  if (!configs || configs.length === 0) return;

  const clientIds = await filterActiveClientIds(configs.map(c => c.client_id)); // v2.5.15 (F4)
  if (clientIds.length === 0) return;
  const aftercareByClient = {};
  for (const c of configs) aftercareByClient[c.client_id] = c.aftercare_instructions;

  const { data: appointments } = await db.supabase
    .from('appointments')
    .select('*')
    .in('client_id', clientIds)
    .eq('appointment_date', dateStr)
    .eq('status', 'completed')
    .eq('followup_48h_sent', false)

  if (!appointments || appointments.length === 0) return;

  // v2.5.35: clinic names for template parameters
  const { data: clinics48 } = await db.supabase.from('clients').select('id, name').in('id', clientIds);
  const clinicName48 = Object.fromEntries((clinics48 || []).map(c => [c.id, c.name]));

  for (const apt of appointments) {
    // v2.5.31: never interrupt a staff takeover with an automated follow-up.
    // Skip WITHOUT marking followup_48h_sent — this job runs every 15 min,
    // so a later run the same day can still deliver it once staff resumes.
    // Fail-safe: a check error suppresses rather than risk the interruption.
    try {
      const { isStaffActive } = require('../middleware/staff-takeover');
      if (isStaffActive(apt.customer_phone).active) {
        console.log(`[REMINDERS] 48h follow-up suppressed, staff conversation active for ${String(apt.customer_phone || '').slice(-4)}`);
        continue;
      }
    } catch (pauseErr) {
      console.error('[REMINDERS] pause check failed, suppressing follow-up (fail-safe):', pauseErr.message);
      continue;
    }
    const message = REMINDER_MESSAGES['followup'](
      apt.customer_name,
      apt.service,
      aftercareByClient[apt.client_id]
    );

    const sent = await sendReminderSmart(
      apt.customer_phone,
      message,
      'mh_post_visit',
      [apt.customer_name || 'there', clinicName48[apt.client_id] || 'the clinic'],
      await resolveD360ApiKey(apt.client_id), // v2.5.6 (F1)
      { kind: '48h follow-up', clientId: apt.client_id } // v2.5.34: delivery-failure attribution
    );

    if (sent) {
      await db.supabase
        .from('appointments')
        .update({ followup_48h_sent: true })
        .eq('id', apt.id);
    }
  }

  console.log(`[REMINDERS] Sent ${appointments.length} 48h follow-ups`);
}

// ─── APPROVAL CONFIRMATION ────────────────────────────────────────

async function sendApprovalConfirmation(appointmentId) {
  const { data: apt } = await db.supabase
    .from('appointments')
    .select('*, clients(name)')
    .eq('id', appointmentId)
    .single();

  if (!apt) return false;

  const message = REMINDER_MESSAGES['approval'](
    apt.customer_name,
    apt.service,
    formatDateStrDisplay(apt.appointment_date),
    normalizeTimeStr(apt.appointment_time)
  );

  const sent = await sendWhatsAppMessage(
    apt.customer_phone,
    message,
    await resolveD360ApiKey(apt.client_id), // v2.5.6 (F1): approval confirmation leaves from the clinic's number
    { kind: 'booking confirmation', clientId: apt.client_id } // v2.5.34: delivery-failure attribution
  );

  // v2.3.3 (Ash): the "Add to Calendar" CTA fires ONLY now — at clinic
  // approval — never at patient-request time. Both calendars (patient +
  // clinic GCal) converge on the same confirmed booking.
  if (sent) {
    try {
      const baseUrl = process.env.WEBHOOK_BASE_URL || 'https://moon-hands-backend.onrender.com';
      const ref = String(apt.id);
      const icsUrl = `${baseUrl}/calendar-event/${ref}?date=${apt.appointment_date}&time=${String(apt.appointment_time).slice(0, 5)}&treatment=${encodeURIComponent(apt.service || 'Appointment')}&clinic=${encodeURIComponent(apt.clients?.name || 'Pixel Vault')}&duration=${parseInt(apt.duration) || 60}`;
      const { getCalendarCTAButtons } = require('../ai/whatsapp-interactive');
      await sendWhatsAppInteractive(apt.customer_phone, getCalendarCTAButtons(ref, icsUrl), null, { kind: 'Add-to-Calendar CTA', clientId: apt.client_id }); // v2.5.34: delivery-failure attribution
    } catch (ctaErr) {
      console.error('[REMINDER] Calendar CTA send failed (confirmation already sent):', ctaErr.message);
    }
    // v2.5.35 (Ash): link (re-)sent — reset calendar tap state + nudge flag.
    // A resend means the booking changed (reschedule/alt-time), so the old
    // tap no longer counts and the patient gets one fresh nudge window.
    require('../utils/calendar-tracking').markCalCtaSent(apt.id).catch(() => {});
  }

  return sent;
}

// ─── HELPERS ──────────────────────────────────────────────────────

// v2.5.35 (Ash): free-form inside the WhatsApp window (free tier), approved
// template outside it. Template status is polled against the clinic's own
// WABA (10-min cache); if not yet approved we fall back to free-form and the
// v2.5.34 delivery monitor alerts on the drop.
async function sendReminderSmart(phone, freeText, tplName, tplParams, apiKey, meta) {
  const { getLastInboundAt, isWhatsAppWindowOpen } = require('../utils/calendar-tracking');
  const { getApprovedTemplates, sendTemplate } = require('../utils/whatsapp-templates');
  const lastIn = await getLastInboundAt(meta.clientId, phone);
  if (isWhatsAppWindowOpen(lastIn)) {
    return sendWhatsAppMessage(phone, freeText, apiKey, meta);
  }
  const approved = await getApprovedTemplates(apiKey || process.env.D360_API_KEY);
  if (approved.has(tplName)) {
    console.log(`[REMINDER] window closed for ${String(phone).slice(-4)}, sending ${tplName} template`);
    return sendTemplate(phone, tplName, tplParams, apiKey, meta);
  }
  console.log(`[REMINDER] window closed for ${String(phone).slice(-4)} but ${tplName} not approved yet, free-form fallback`);
  return sendWhatsAppMessage(phone, freeText, apiKey, meta);
}

function minutesFromTime(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  return h * 60 + m;
}

// ─── CALENDAR NUDGES (v2.5.35, Ash) ───────────────────────────────
// If the patient never tapped the Add-to-Calendar link within ~24h of
// approval, nudge them once — business-hours only, WhatsApp-window-checked,
// timing per computeNudgePlan (due at +24h; early before end of day if due
// falls after close; next working slot otherwise).
let calNudgeLatch = false;

async function sendCalNudges() {
  if (calNudgeLatch) return;
  const sg = sgNowParts();
  if (!inSendWindow(sg.nowHour)) return; // business hours only (SG)

  const { computeNudgePlan, getLastInboundAt, isWhatsAppWindowOpen } = require('../utils/calendar-tracking');

  const { data: appointments, error } = await db.supabase
    .from('appointments')
    .select('*')
    .not('cal_cta_sent_at', 'is', null)
    .is('cal_cta_tapped_at', null)
    .eq('cal_nudge_sent', false)
    .eq('status', 'confirmed')
    .gte('appointment_date', sg.todayStr);

  if (error && error.code === '42703') { calNudgeLatch = true; console.warn('[CAL-NUDGE] columns missing (42703) - job latched off until SQL migration runs'); return; }
  if (!appointments || appointments.length === 0) return;

  const clientIds = [...new Set(appointments.map(a => a.client_id))];
  const { data: clinics } = await db.supabase.from('clients').select('id, name').in('id', clientIds);
  const clinicName = Object.fromEntries((clinics || []).map(c => [c.id, c.name]));

  let sentCount = 0;
  for (const apt of appointments) {
    const plan = computeNudgePlan(apt.cal_cta_sent_at, new Date());
    if (plan.action !== 'send') continue;

    // Never fire into a closed WhatsApp window — the nudge stays queued for
    // the next cycle while the patient is reachable again.
    const lastIn = await getLastInboundAt(apt.client_id, apt.customer_phone);
    if (!isWhatsAppWindowOpen(lastIn)) {
      console.log(`[CAL-NUDGE] skip ${String(apt.customer_phone).slice(-4)} - WhatsApp window closed, nudge stays queued`);
      continue;
    }

    const baseUrl = process.env.WEBHOOK_BASE_URL || 'https://moon-hands-backend.onrender.com';
    const ref = String(apt.id);
    const clinic = clinicName[apt.client_id] || 'the clinic';
    const icsUrl = `${baseUrl}/calendar-event/${ref}?date=${apt.appointment_date}&time=${String(apt.appointment_time).slice(0, 5)}&treatment=${encodeURIComponent(apt.service || 'Appointment')}&clinic=${encodeURIComponent(clinic)}&duration=${parseInt(apt.duration) || 60}`;
    // v2.5.37 (Ash): the raw icsUrl text looked unprofessional — it
    // exposed the Render backend URL to patients. Resend the SAME
    // Add-to-Calendar CTA button card the approval flow uses, with the
    // nudge copy as the button body: one tap, no visible URL. Goes out on
    // the clinic's own key and registers its wamid for failure tracking.
    const nudgeBody = `Hi ${apt.customer_name || 'there'}, one small tip for your ${apt.service || 'appointment'} at ${clinic} on ${formatDateStrDisplay(apt.appointment_date)} at ${normalizeTimeStr(apt.appointment_time)}: tap below to add it to your calendar, and your phone will remind you automatically.`;
    const { getCalendarCTAButtons } = require('../ai/whatsapp-interactive');
    const sent = await sendWhatsAppInteractive(apt.customer_phone, getCalendarCTAButtons(ref, icsUrl, nudgeBody), await resolveD360ApiKey(apt.client_id), { kind: 'calendar nudge', clientId: apt.client_id });
    if (sent) {
      await db.supabase.from('appointments').update({ cal_nudge_sent: true }).eq('id', apt.id);
      sentCount++;
      console.log(`[CAL-NUDGE] sent to ${String(apt.customer_phone).slice(-4)} (${plan.reason})`);
    }
  }
  if (sentCount) console.log(`[CAL-NUDGE] Sent ${sentCount} calendar nudges`);
}

// ─── CRON RUNNER ──────────────────────────────────────────────────

async function runAllReminders() {
  console.log('[REMINDERS] Running reminder jobs...');
  await send24hReminders();
  await send1hReminders();
  await send48hFollowups();
  await sendCalNudges(); // v2.5.35
  console.log('[REMINDERS] Complete');
}

// ─── EXPORTS ──────────────────────────────────────────────────────

module.exports = {
  runAllReminders,
  send24hReminders,
  send1hReminders,
  send48hFollowups,
  sendCalNudges,
  sendApprovalConfirmation,
  sendReminderSmart,
  sendWhatsAppMessage,
  sgNowParts,
  inOneHourWindow,
  inSendWindow,
  SEND_WINDOW
};
