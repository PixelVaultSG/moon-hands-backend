/**
 * Moon Hands — Waitlist Re-engagement Engine
 * 
 * Runs every 15 minutes. Monitors for:
 * 1. Cancelled appointments → freed slots
 * 2. Matches freed slots to active waitlist entries
 * 3. Sends proactive WhatsApp to waiting patients
 * 4. Patient replies "Yes" → AI auto-books
 * 
 * Also: When checking availability, suggests 2 alternative slots
 * before offering waitlist.
 */

require('dotenv').config();
const { supabase } = require('../supabase/client');
const { getTodaySG } = require('../utils/date-helpers');
const { getPremiumClientIds } = require('../utils/plan-gate');
const { resolveD360ApiKey } = require('../utils/d360-keys'); // v2.5.6 (F1): per-clinic outbound keys

const CONFIG = {
  CHECK_INTERVAL_MS: 15 * 60 * 1000, // 15 minutes
  ENABLED: process.env.WAITLIST_REENGAGEMENT_ENABLED !== 'false',
  // How far back to look for newly-cancelled appointments
  CANCELATION_LOOKBACK_MINUTES: 20,
  // Max waitlist entries to process per run
  MAX_ENTRIES_PER_RUN: 10,
  // Cooldown: don't re-notify same patient for same slot within X hours
  NOTIFICATION_COOLDOWN_HOURS: 4,
};

// ─── MAIN ENTRY POINT ────────────────────────────────────────────

async function runWaitlistCheck() {
  if (!CONFIG.ENABLED) {
    console.log('[WAITLIST] Re-engagement disabled');
    return;
  }

  const startTime = Date.now();
  console.log('[WAITLIST] ═══════════════════════════════════════════');
  console.log('[WAITLIST] Checking for freed slots...');

  try {
    // Step 1: Find recently cancelled appointments
    const freedSlots = await findRecentlyCancelledAppointments();
    if (freedSlots.length === 0) {
      console.log('[WAITLIST] No recently cancelled appointments');
      return;
    }
    console.log(`[WAITLIST] Found ${freedSlots.length} freed slot(s)`);

    // v2.2.9: Waitlist Auto-Fill is a Premium-tier feature. Filter freed
    // slots to entitled clinics BEFORE any patient is notified — a
    // downgrade (plan flip) stops outreach on the very next tick.
    const premiumIds = await getPremiumClientIds(supabase);
    const gatedSlots = freedSlots.filter(s => premiumIds.has(s.client_id));
    if (gatedSlots.length < freedSlots.length) {
      console.log(`[WAITLIST] Plan gate: skipped ${freedSlots.length - gatedSlots.length} freed slot(s) from non-Premium clinic(s)`);
    }
    if (gatedSlots.length === 0) {
      console.log('[WAITLIST] All freed slots gated out (non-Premium clinics)');
      return;
    }

    // Step 2: For each freed slot, find matching waitlist entries
    let notificationsSent = 0;
    for (const slot of gatedSlots) {
      const matches = await findMatchingWaitlistEntries(slot);
      for (const entry of matches.slice(0, 3)) { // Max 3 per slot
        const sent = await sendWaitlistNotification(slot, entry);
        if (sent) notificationsSent++;
      }
    }

    console.log(`[WAITLIST] Sent ${notificationsSent} notification(s) (${Date.now() - startTime}ms)`);
    console.log('[WAITLIST] ═══════════════════════════════════════════');

  } catch (err) {
    console.error('[WAITLIST] Error:', err.message);
  }
}

// ─── FIND FREED SLOTS ────────────────────────────────────────────

async function findRecentlyCancelledAppointments() {
  const lookback = new Date(Date.now() - CONFIG.CANCELATION_LOOKBACK_MINUTES * 60000);

  // Find appointments cancelled in the last 20 minutes
  // that are for FUTURE dates (don't bother with past appointments)
  const today = getTodaySG(); // v2.2.7: SG date

  const { data, error } = await supabase
    .from('appointments')
    .select('id, client_id, customer_phone, customer_name, service, appointment_date, appointment_time, updated_at')
    .eq('status', 'cancelled')
    .gte('updated_at', lookback.toISOString())
    .gte('appointment_date', today)
    .order('updated_at', { ascending: false })
    .limit(20);

  if (error) {
    console.error('[WAITLIST] Error finding cancelled appts:', error.message);
    return [];
  }

  // v2.5.15 (F4): Invariant 7 — never re-engage waitlist patients for a
  // sleeping clinic; a cancelled slot there frees nothing sellable.
  // Fail-closed: filter query error → skip the run (retries next cycle).
  const clinicIds = [...new Set((data || []).map(a => a.client_id))];
  let activeIds = new Set();
  if (clinicIds.length > 0) {
    const { data: activeRows, error: actErr } = await supabase
      .from('clients')
      .select('id')
      .in('id', clinicIds)
      .eq('status', 'active');
    if (actErr) {
      console.error('[WAITLIST] active-clinic filter failed:', actErr.message);
      return [];
    }
    activeIds = new Set((activeRows || []).map(r => r.id));
  }

  // Deduplicate: same client + date + time = one freed slot
  const seen = new Set();
  return (data || []).filter(a => {
    if (!activeIds.has(a.client_id)) return false;
    const key = `${a.client_id}:${a.appointment_date}:${a.appointment_time}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ─── FIND MATCHING WAITLIST ENTRIES ──────────────────────────────

async function findMatchingWaitlistEntries(freedSlot) {
  // Look for waitlist entries on the same date, same clinic, same or similar service
  const { data, error } = await supabase
    .from('waitlist')
    .select('*')
    .eq('client_id', freedSlot.client_id)
    .eq('status', 'active')
    .or(`preferred_date.eq.${freedSlot.appointment_date},preferred_date.is.null`)
    .order('created_at', { ascending: true }) // FIFO — oldest first
    .limit(CONFIG.MAX_ENTRIES_PER_RUN);

  if (error) {
    console.error('[WAITLIST] Error finding waitlist entries:', error.message);
    return [];
  }

  // Filter: check cooldown (don't re-notify recently notified)
  const now = Date.now();
  return (data || []).filter(entry => {
    // Skip if no phone number
    if (!entry.customer_phone) return false;

    // Check cooldown
    if (entry.last_notified_at) {
      const hoursSince = (now - new Date(entry.last_notified_at).getTime()) / 3600000;
      if (hoursSince < CONFIG.NOTIFICATION_COOLDOWN_HOURS) return false;
    }

    return true;
  });
}

// ─── SEND NOTIFICATION ───────────────────────────────────────────

async function sendWaitlistNotification(freedSlot, waitlistEntry) {
  try {
    // v2.5.31: never interrupt a staff takeover with an automated offer.
    // Skipping leaves the entry un-notified (cooldown untouched), so a
    // LATER freed slot can still be offered — only this one is skipped.
    // Fail-safe: a check error suppresses rather than risk the interruption.
    try {
      const { isStaffActive } = require('../middleware/staff-takeover');
      if (isStaffActive(waitlistEntry.customer_phone).active) {
        console.log(`[WAITLIST] Offer suppressed, staff conversation active for ${String(waitlistEntry.customer_phone || '').slice(-4)}`);
        return false;
      }
    } catch (pauseErr) {
      console.error('[WAITLIST] pause check failed, suppressing offer (fail-safe):', pauseErr.message);
      return false;
    }
    // Get clinic details
    const { data: clinic } = await supabase
      .from('clients')
      .select('name, slug')
      .eq('id', freedSlot.client_id)
      .single();

    const clinicName = clinic?.name || 'our clinic';
    const patientName = waitlistEntry.customer_name || 'there';

    // v2.3.3: reformatted template (Ash — "it looks ugly"). Emoji-led rows,
    // bold clinic name, urgency line. Buttons: YES → pending booking (clinic
    // still approves); NO → removed from waitlist. Plain-text fallback kept.
    const message = `🎉 Good news, ${patientName}!\n\n` +
      `A slot just opened at *${clinicName}*:\n\n` +
      `💆 ${freedSlot.service}\n` +
      `📅 ${formatDate(freedSlot.appointment_date)}\n` +
      `🕐 ${formatTime(freedSlot.appointment_time)}\n\n` +
      `Want me to grab it for you? First come, first served, tap below (or reply YES / NO).`;

    const { buildQuickReplyButtons } = require('../ai/whatsapp-interactive');
    const buttons = buildQuickReplyButtons({
      body: message,
      footer: '✅ Yes = booking request, the clinic still confirms',
      buttons: [
        { id: `wl_yes_${waitlistEntry.id}`, title: '✅ Yes, book it' },
        { id: `wl_no_${waitlistEntry.id}`, title: '❌ Not now' },
      ],
    });

    // v2.5.6 (F1): resolve the clinic's own 360dialog key so the offer leaves
    // from the clinic's WABA number, not the shared demo number.
    const clinicD360Key = await resolveD360ApiKey(waitlistEntry.client_id);
    let sent = await sendWhatsAppInteractive(waitlistEntry.customer_phone, buttons, clinicD360Key);
    if (!sent) {
      const textFallback = message.replace('tap below (or reply YES / NO).',
        'reply *YES* to book this slot, or *NO* to leave the waitlist.');
      sent = await sendWhatsAppMessage(waitlistEntry.customer_phone, textFallback, clinicD360Key);
    }

    if (sent) {
      // Mark as notified
      await supabase
        .from('waitlist')
        .update({
          last_notified_at: new Date().toISOString(),
          notified_slot_date: freedSlot.appointment_date,
          notified_slot_time: freedSlot.appointment_time,
          notified_service: freedSlot.service,
        })
        .eq('id', waitlistEntry.id);

      console.log(`[WAITLIST] ✅ Notified ${maskPhone(waitlistEntry.customer_phone)} about ${freedSlot.appointment_date} ${freedSlot.appointment_time}`);
      return true;
    }

    return false;
  } catch (err) {
    console.error('[WAITLIST] Failed to send notification:', err.message);
    return false;
  }
}

// ─── ALTERNATIVE SLOT SUGGESTIONS ────────────────────────────────
// Used by bot-engine when a slot is not available

/**
 * Find 2 alternative time slots near the requested date/time.
 * Called from bot-engine when the primary slot is unavailable.
 */
async function findAlternativeSlots(clientId, requestedDate, requestedTime, serviceName, clientConfig) {
  try {
    // Get operating hours
    const dayOfWeek = new Date(requestedDate).getDay();
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const dayName = days[dayOfWeek];

    const hours = (clientConfig.operating_hours || []).find(h => h.day === dayName);
    if (!hours || !hours.isOpen) {
      // Clinic closed that day — check next 3 days
      return await findSlotsOnNearbyDays(clientId, requestedDate, serviceName, clientConfig, 3);
    }

    // Check same day for other times
    const { data: existing } = await supabase
      .from('appointments')
      .select('appointment_time')
      .eq('client_id', clientId)
      .eq('appointment_date', requestedDate)
      .in('status', ['confirmed', 'pending']);

    const bookedTimes = (existing || []).map(a => a.appointment_time);
    const service = (clientConfig.services || []).find(s =>
      s.name.toLowerCase() === (serviceName || '').toLowerCase()
    );
    const duration = parseInt(service?.duration) || 60;

    // Generate all possible slots
    const slots = generateSlotsForDay(hours.open_time, hours.close_time, duration, bookedTimes);

    // Filter out the requested time, return closest 2
    const requestedMinutes = timeToMinutes(requestedTime);
    const alternatives = slots
      .filter(s => s !== requestedTime)
      .sort((a, b) => Math.abs(timeToMinutes(a) - requestedMinutes) - Math.abs(timeToMinutes(b) - requestedMinutes))
      .slice(0, 2);

    if (alternatives.length >= 2) {
      return { date: requestedDate, slots: alternatives };
    }

    // Not enough slots same day — check next day
    const nextDayResult = await findSlotsOnNearbyDays(clientId, requestedDate, serviceName, clientConfig, 1);
    if (nextDayResult.slots.length > 0) {
      return {
        date: requestedDate,
        slots: [...alternatives, ...nextDayResult.slots].slice(0, 2)
      };
    }

    return { date: requestedDate, slots: alternatives };

  } catch (err) {
    console.error('[WAITLIST] Error finding alternatives:', err.message);
    return { date: requestedDate, slots: [] };
  }
}

async function findSlotsOnNearbyDays(clientId, fromDate, serviceName, clientConfig, maxDays) {
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const service = (clientConfig.services || []).find(s =>
    s.name.toLowerCase() === (serviceName || '').toLowerCase()
  );
  const duration = parseInt(service?.duration) || 60;

  for (let offset = 1; offset <= maxDays; offset++) {
    const checkDate = new Date(fromDate);
    checkDate.setDate(checkDate.getDate() + offset);
    const dateStr = checkDate.toISOString().split('T')[0];
    const dayName = days[checkDate.getDay()];

    const hours = (clientConfig.operating_hours || []).find(h => h.day === dayName);
    if (!hours || !hours.isOpen) continue;

    const { data: existing } = await supabase
      .from('appointments')
      .select('appointment_time')
      .eq('client_id', clientId)
      .eq('appointment_date', dateStr)
      .in('status', ['confirmed', 'pending']);

    const bookedTimes = (existing || []).map(a => a.appointment_time);
    const slots = generateSlotsForDay(hours.open_time, hours.close_time, duration, bookedTimes);

    if (slots.length >= 2) {
      return { date: dateStr, slots: slots.slice(0, 2) };
    } else if (slots.length === 1) {
      return { date: dateStr, slots };
    }
  }

  return { date: null, slots: [] };
}

function generateSlotsForDay(openTime, closeTime, duration, bookedTimes) {
  const openMinutes = timeToMinutes(openTime);
  const closeMinutes = timeToMinutes(closeTime);
  const interval = 30; // 30-min slots

  const slots = [];
  for (let t = openMinutes; t + duration <= closeMinutes; t += interval) {
    const slotStr = minutesToTime(t);
    // Check if this slot overlaps with any booked time
    const overlaps = bookedTimes.some(bt => {
      const btMin = timeToMinutes(bt);
      return (t < btMin + duration) && (t + duration > btMin);
    });
    if (!overlaps) {
      slots.push(slotStr);
    }
  }
  return slots;
}

// ─── UTILITY FUNCTIONS ───────────────────────────────────────────

function timeToMinutes(t) {
  if (!t) return 0;
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

function minutesToTime(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function formatDate(dateStr) {
  const d = new Date(dateStr + 'T00:00:00+08:00');
  // v2.3.0: pin SG timezone — without it the server TZ (UTC on Render)
  // renders the weekday one day early.
  return d.toLocaleDateString('en-SG', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'Asia/Singapore' });
}

function formatTime(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
}

function maskPhone(phone) {
  return phone?.slice(-4).padStart(phone.length, '*') || '****';
}

// ─── SEND WHATSAPP MESSAGE ───────────────────────────────────────

// v2.3.0: interactive (button) sender — same D360 endpoint, type interactive
async function sendWhatsAppInteractive(to, interactivePayload, apiKey = null) {
  const d360Key = apiKey || process.env.D360_API_KEY; // v2.5.6 (F1): per-clinic key wins, env fallback
  if (!d360Key) {
    console.warn('[WAITLIST] D360_API_KEY not set');
    return false;
  }
  const D360_API_URL = process.env.D360_API_URL || 'https://waba.360dialog.io/v1/messages';
  try {
    const result = await fetch(D360_API_URL, {
      method: 'POST',
      headers: { 'D360-API-KEY': d360Key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'interactive',
        interactive: interactivePayload.interactive
      })
    });
    return result.ok;
  } catch (err) {
    console.error('[WAITLIST] Interactive send error:', err.message);
    return false;
  }
}

async function sendWhatsAppMessage(to, text, apiKey = null) {
  const d360Key = apiKey || process.env.D360_API_KEY; // v2.5.6 (F1): per-clinic key wins, env fallback
  if (!d360Key) {
    console.warn('[WAITLIST] D360_API_KEY not set');
    return false;
  }
  text = require('../utils/text-polish').polishPatientText(text); // v2.5.33: no em-dashes reach patients

  const D360_API_URL = process.env.D360_API_URL || 'https://waba.360dialog.io/v1/messages';

  try {
    const result = await fetch(D360_API_URL, {
      method: 'POST',
      headers: {
        'D360-API-KEY': d360Key,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: text.substring(0, 4096) }
      })
    });

    if (result.ok) {
      // v2.5.34: register wamid so a 'failed' status callback matches this message
      try {
        const d = await result.json();
        require('../server/delivery-monitor').recordOutbound(d?.messages?.[0]?.id, { phone: to, kind: 'waitlist re-engagement', text });
      } catch (e) { /* telemetry only */ }
      console.log(`[WAITLIST] WhatsApp sent to ${maskPhone(to)}`);
      return true;
    }
    console.error(`[WAITLIST] WhatsApp failed: HTTP ${result.status}`);
    return false;
  } catch (err) {
    console.error(`[WAITLIST] WhatsApp error: ${err.message}`);
    return false;
  }
}

// ─── SCHEDULER ───────────────────────────────────────────────────

function startWaitlistScheduler() {
  if (!CONFIG.ENABLED) {
    console.log('[WAITLIST] Scheduler disabled');
    return;
  }

  console.log(`[WAITLIST] Scheduler started, checking every ${CONFIG.CHECK_INTERVAL_MS / 60000} minutes`);

  // Run immediately on startup, then every 15 minutes
  setTimeout(() => {
    runWaitlistCheck();
    setInterval(runWaitlistCheck, CONFIG.CHECK_INTERVAL_MS);
  }, 10000); // 10 second delay on startup
}

// ─── EXPORTS ─────────────────────────────────────────────────────

// ─── PATIENT REPLY HANDLING (v2.3.0) ─────────────────────────────
// Deterministic, no LLM. Buttons wl_yes_/wl_no_ route here via bot-engine;
// typed YES/NO lands here via the guarded text fallback.

const digitsOnly = (p) => String(p || '').replace(/\D/g, '');
const samePhone = (a, b) => {
  const da = digitsOnly(a), db = digitsOnly(b);
  return da.length >= 8 && db.length >= 8 && (da.endsWith(db.slice(-8)) || db.endsWith(da.slice(-8)));
};

/**
 * A waitlist offer is outstanding for this phone: active entry, notified
 * in the last 48h, slot still in the future (SG date).
 */
async function findPendingWaitlistReply(patientPhone) {
  try {
    const cutoff = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const { data, error } = await supabase
      .from('waitlist')
      .select('*')
      .eq('status', 'active')
      .gte('last_notified_at', cutoff)
      .order('last_notified_at', { ascending: false })
      .limit(20);
    if (error || !data) return null;
    const today = getTodaySG();
    return data.find(e =>
      samePhone(e.customer_phone, patientPhone) &&
      e.notified_slot_date && e.notified_slot_date >= today
    ) || null;
  } catch (err) {
    console.error('[WAITLIST] findPendingWaitlistReply error:', err.message);
    return null;
  }
}

/**
 * YES → create PENDING booking for the notified slot (clinic still
 * approves via Telegram) and mark the entry fulfilled.
 * NO  → remove the patient from the waitlist.
 */
async function handleWaitlistReply(entryId, accepted, patientPhone) {
  try {
    const { data: entry, error } = await supabase
      .from('waitlist')
      .select('*')
      .eq('id', entryId)
      .single();

    if (error || !entry) {
      return { success: false, text: "That waitlist offer has expired, but I'd be happy to book you an appointment. What day works for you?" };
    }
    if (!samePhone(entry.customer_phone, patientPhone)) {
      console.warn(`[WAITLIST] phone mismatch on reply: entry=${entryId}`);
      return { success: false, text: "Sorry, that waitlist offer isn't linked to your number." };
    }
    if (entry.status !== 'active') {
      return { success: false, text: "That slot is no longer available, it may have just been taken. Would you like me to check other times for you?" };
    }

    if (!accepted) {
      await supabase
        .from('waitlist')
        .update({ status: 'removed', updated_at: new Date().toISOString() })
        .eq('id', entryId);
      console.log(`[WAITLIST] ${maskPhone(patientPhone)} declined, removed from waitlist (entry ${entryId})`);
      return { success: true, text: "No problem at all, I've taken you off the waitlist. If you'd like to book a different time slot instead, just tell me a day that suits you! 😊" };
    }

    const slotDate = entry.notified_slot_date || entry.preferred_date;
    const slotTime = entry.notified_slot_time;
    const service = entry.notified_service || entry.preferred_service;
    if (!slotDate || !slotTime || !service) {
      return { success: false, text: "I'm missing some details for that slot, let me book you manually. What day and time would you like?" };
    }
    if (slotDate < getTodaySG()) {
      return { success: false, text: "That slot has already passed, sorry about the late notice! Can I find you a new time?" };
    }

    // Pending booking → clinic approval flow (Ash: "clinic to still approve")
    const { createBooking } = require('../ai/expert-system/function-handlers');
    const result = await createBooking({
      client_id: entry.client_id,
      customer_name: entry.customer_name,
      customer_phone: entry.customer_phone,
      service_name: service,
      appointment_date: slotDate,
      appointment_time: slotTime,
      notes: 'Booked via Waitlist Auto-Fill (patient accepted offer)',
    });

    if (!result.success) {
      console.warn(`[WAITLIST] accept failed for entry ${entryId}: ${result.error}`);
      return { success: false, text: `Ah, that slot looks like it was just taken. Would you like me to find you the next available time instead?` };
    }

    await supabase
      .from('waitlist')
      .update({ status: 'fulfilled', updated_at: new Date().toISOString() })
      .eq('id', entryId);
    console.log(`[WAITLIST] ${maskPhone(patientPhone)} accepted, pending booking created, entry ${entryId} fulfilled`);
    return {
      success: true,
      text: `✅ Lovely! I've requested *${service}* on ${formatDate(slotDate)} at ${formatTime(slotTime)} for you.\n\nThe clinic will confirm it shortly, you'll get a message here the moment it's approved.`
    };
  } catch (err) {
    console.error('[WAITLIST] handleWaitlistReply error:', err.message);
    return { success: false, text: "Sorry, something hiccuped on my end. Please try again in a moment!" };
  }
}

module.exports = {
  runWaitlistCheck,
  startWaitlistScheduler,
  findAlternativeSlots, // Used by bot-engine
  findPendingWaitlistReply, // v2.3.0 — bot-engine text fallback
  handleWaitlistReply,      // v2.3.0 — bot-engine button routing
  CONFIG,
};
