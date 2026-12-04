/**
 * utils/calendar-tracking.js (v2.5.35, Ash)
 *
 * Add-to-Calendar tap tracking + nudge scheduling.
 *
 * Honest scope: we can never know the patient SAVED the event — the add
 * happens inside Google/Apple's app. We track the ICS download (the tap on
 * the link), which is the closest honest signal.
 *
 * Schema (Ash runs once in Supabase SQL editor; until then the 42703 latch
 * keeps every write a graceful no-op, same pattern as utils/d360-keys.js):
 *   ALTER TABLE appointments
 *     ADD COLUMN IF NOT EXISTS cal_cta_sent_at timestamptz,
 *     ADD COLUMN IF NOT EXISTS cal_cta_tapped_at timestamptz,
 *     ADD COLUMN IF NOT EXISTS cal_nudge_sent boolean DEFAULT false;
 */

const SEND_WINDOW = { startHour: 8, endHour: 21 }; // SG — same as jobs/reminders.js

let columnLatch = false;

function is42703(error) {
  return error && (error.code === '42703' || /cal_cta_|cal_nudge/i.test(error.message || ''));
}

// Called when the approval confirmation (+ ICS link) is (re-)sent.
// A resend means the booking changed — reset the tap state and the nudge flag.
async function markCalCtaSent(appointmentId) {
  if (columnLatch) return;
  try {
    const { supabase } = require('../supabase/client');
    const { error } = await supabase
      .from('appointments')
      .update({ cal_cta_sent_at: new Date().toISOString(), cal_cta_tapped_at: null, cal_nudge_sent: false })
      .eq('id', appointmentId);
    if (error && is42703(error)) { columnLatch = true; console.warn('[CAL-TRACK] columns missing (42703) - tap tracking latched off until SQL migration runs'); }
  } catch (e) {
    console.warn('[CAL-TRACK] markSent error:', e.message);
  }
}

// Called by the /calendar-event endpoint when a patient downloads the ICS.
async function markCalCtaTapped(bookingRef) {
  if (columnLatch) return;
  try {
    const { supabase } = require('../supabase/client');
    const { error } = await supabase
      .from('appointments')
      .update({ cal_cta_tapped_at: new Date().toISOString() })
      .eq('id', bookingRef);
    if (error && is42703(error)) { columnLatch = true; console.warn('[CAL-TRACK] columns missing (42703) - tap tracking latched off until SQL migration runs'); }
  } catch (e) {
    console.warn('[CAL-TRACK] markTapped error:', e.message);
  }
}

// Latest patient inbound message time (WhatsApp window anchor).
async function getLastInboundAt(clientId, phone) {
  try {
    const { supabase } = require('../supabase/client');
    const { data } = await supabase
      .from('conversations')
      .select('created_at')
      .eq('client_id', clientId)
      .eq('customer_phone', phone)
      .order('created_at', { ascending: false })
      .limit(1);
    return data && data[0] ? data[0].created_at : null;
  } catch (e) {
    console.warn('[CAL-TRACK] lastInbound error:', e.message);
    return null;
  }
}

function isWhatsAppWindowOpen(lastInboundAt, nowMs = Date.now()) {
  if (!lastInboundAt) return false;
  return nowMs - new Date(lastInboundAt).getTime() < 24 * 3600 * 1000;
}

/**
 * Ash's timing rule for the calendar nudge:
 *  - due = link sent + 24h.
 *  - If due lands inside working hours -> send at due.
 *  - If due lands after today's close (off-hours tonight) and we are still
 *    inside today's working hours -> send early, "prior to end of day".
 *  - If we are outside working hours when due arrives -> send at the next
 *    working slot (never more than ~13h late, inside the 24h grace).
 * All times SG wall clock. Pure function so the harness can pin the math.
 */
function sgPartsOf(date) {
  const d = new Date(date.getTime() + 8 * 3600 * 1000); // UTC -> SG wall clock
  return {
    dateStr: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`,
    hour: d.getUTCHours()
  };
}

function computeNudgePlan(sentAtISO, nowDate) {
  const dueMs = new Date(sentAtISO).getTime() + 24 * 3600 * 1000;
  const nowMs = nowDate.getTime();
  const dueSG = sgPartsOf(new Date(dueMs));
  const nowSG = sgPartsOf(nowDate);
  const inHoursNow = nowSG.hour >= SEND_WINDOW.startHour && nowSG.hour < SEND_WINDOW.endHour;

  if (nowMs >= dueMs) {
    if (inHoursNow) return { action: 'send', reason: 'due reached inside working hours' };
    return { action: 'wait', reason: 'due reached but off-hours; next working slot (within 24h grace)' };
  }
  // due is in the future
  const dueSameDay = dueSG.dateStr === nowSG.dateStr;
  const dueAfterClose = dueSG.hour >= SEND_WINDOW.endHour;
  if (inHoursNow && dueSameDay && dueAfterClose) {
    return { action: 'send', reason: 'due falls after close today; sending early, prior to end of day' };
  }
  return { action: 'wait', reason: 'due later' };
}

module.exports = {
  markCalCtaSent,
  markCalCtaTapped,
  getLastInboundAt,
  isWhatsAppWindowOpen,
  computeNudgePlan,
  _isLatched: () => columnLatch
};
