/**
 * Moon Hands — Smart Router v2
 * 
 * Multi-intent aware, stateful conversation routing.
 * 
 * Flow:
 *   1. Check conversation state (are we in a booking flow? awaiting confirmation?)
 *   2. Extract intents from message (supports multi-intent)
 *   3. If multi-intent detected → ask for confirmation
 *   4. If in booking flow → extract fields, progress state machine
 *   5. If single simple intent → hardcoded handler
 *   6. If complex → OpenAI function calling
 */

const { matchIntents } = require('./intent-matcher');
const { executeHandler } = require('./intent-handlers');
const {
  BOOKING_STATES,
  getState,
  setState,
  resetIdle,
  extractBookingFields,
  isConfirmation,
  isDenial,
  isAgreement,
  setKnownName,
  getKnownName,
} = require('./conversation-state');
const { sumServicePrices, formatPriceTotal } = require('../utils/price');

// Intents that ALWAYS go to OpenAI
const AI_ONLY_INTENTS = ['complaint', 'vague_question', 'emotional_support'];

// Booking-related intents
const BOOKING_INTENTS = ['book_appointment', 'check_availability', 'reschedule', 'booking_request'];

/**
 * Auto-categorize a service by name. Used consistently across the booking flow.
 */
function getCategory(s) {
  if (s.category) return s.category;
  const name = s.name.toLowerCase();
  if (name.includes('botox') || name.includes('filler') || name.includes('rejuran') || name.includes('profhilo') || name.includes('inject')) return 'Injectables';
  if (name.includes('facial') || name.includes('peel') || name.includes('hydra') || name.includes('cleanse')) return 'Facials';
  if (name.includes('laser') || name.includes('ipl') || name.includes('bbl') || name.includes('pigment')) return 'Laser';
  if (name.includes('hifu') || name.includes('thread') || name.includes('lift') || name.includes('tighten') || name.includes('thermage') || name.includes('ultherapy')) return 'Lifting & Tightening';
  if (name.includes('body') || name.includes('slim') || name.includes('sculpt') || name.includes('fat') || name.includes('ems')) return 'Body';
  if (name.includes('skin') || name.includes('booster') || name.includes('pores') || name.includes('texture')) return 'Skin';
  return 'Other';
}

/**
 * Check if patient has a booking with pending_alternative status.
 * Returns the booking or null.
 * SCOPED BY CLINIC: without client_id this leaks across clinics — a patient
 * with a pending alternative at Clinic A would hijack their conversation at
 * Clinic B (proven in prod: aesthetic booking surfaced on chiro number).
 */
async function checkPendingAlternative(patientPhone, clientId) {
  try {
    // v2.4.7: was a SILENT fail-closed — if clinicConfig.id is missing (demo
    // fallback, broken row), alternative-confirmations died invisibly and the
    // message fell through to the AI. Fail-closed stays; now it's loud.
    if (!clientId) {
      console.warn('[SMART_ROUTER] checkPendingAlternative called without clinic id, STEP 0 skipped (fail-closed)');
      return null;
    }
    const db = require('../supabase/client');
    const { data, error } = await db.supabase
      .from('appointments')
      .select('*')
      .eq('customer_phone', patientPhone)
      .eq('client_id', clientId) // DATA ISOLATION
      .eq('status', 'pending_alternative')
      .order('created_at', { ascending: false })
      .limit(1);
    if (error || !data || data.length === 0) return null;
    return data[0];
  } catch (err) {
    console.error('[SMART_ROUTER] checkPendingAlternative error:', err.message);
    return null;
  }
}

/**
 * Main entry point
 */
async function routeMessage(message, clinicConfig, patientPhone = null, conversationHistory = [], forcedIntents = null) {
  const startTime = Date.now();
  const phone = patientPhone || 'unknown';

  // ── STEP 0: Check for pending alternative booking confirmations ──
  // If clinic suggested an alternative time via Telegram and patient replies on WhatsApp
  const pendingAlt = await checkPendingAlternative(phone, clinicConfig?.id);
  if (pendingAlt) {
    // 0a — Patient confirms with YES / agreement phrase
    if (isConfirmation(message) || isAgreement(message)) {
      const { handlePatientConfirmAlternative } = require('../telegram/booking-notifications');
      const result = await handlePatientConfirmAlternative(pendingAlt.id);
      if (result.success) {
        // v2.4.6 (Ash): when the approval confirmation (approval text +
        // "Add to Calendar" CTA) was just sent by handlePatientConfirmAlternative,
        // it REPLACES this chat reply — the patient must see exactly one
        // confirmation, identical to the /approve flow. Fail-open: if the
        // approval send failed, keep the old text so the patient still gets
        // a confirmation in-chat.
        if (result.approvalSent) {
          return {
            text: null,
            source: 'hardcoded',
            intents: ['alt_confirmed'],
            alreadySent: true,
            cost_saved: 1,
            latency_ms: Date.now() - startTime
          };
        }
        return {
          text: `✅ Great! Your appointment has been confirmed with the new time. We look forward to seeing you then!`,
          source: 'hardcoded',
          cost_saved: 1,
          latency_ms: Date.now() - startTime
        };
      }
      // Confirmation failed — let patient know and keep the pending state
      return {
        text: `❌ Sorry, I couldn't confirm that alternative time. ${result.error || 'Please reply with a different date and time, or call us directly.'}`,
        source: 'hardcoded',
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    }

    // 0b — Patient counters with a different time (e.g., "How about 3pm?")
    const fields = extractBookingFields(message, clinicConfig?.config?.services || []);
    if (fields.date || fields.time) {
      // VALIDATE the proposed slot before bothering the clinic with it:
      // opening hours + duration fits + conflicts with existing bookings
      const services = clinicConfig?.config?.services || [];
      const svc = services.find(s => pendingAlt.service &&
        String(s.name || '').toLowerCase() === String(pendingAlt.service).toLowerCase());
      const durMin = parseInt(svc?.duration) || pendingAlt.duration || 60;
      const valDate = fields.date || pendingAlt.appointment_date;
      const valTime = fields.time || pendingAlt.appointment_time;
      const { validateBookingSlot } = require('./availability-engine');
      const v = await validateBookingSlot(clinicConfig?.id, valDate, valTime, durMin, clinicConfig, pendingAlt.id);
      if (!v.ok) {
        const { formatBookingDateTime } = require('../utils/date-helpers');
        return {
          text: `I'm sorry, ${formatBookingDateTime(valDate, valTime)} won't work, ${v.reason}. Could you suggest another day or time?`,
          source: 'hardcoded',
          cost_saved: 1,
          latency_ms: Date.now() - startTime
        };
      }
      const { handlePatientCounterProposal } = require('../telegram/booking-notifications');
      const result = await handlePatientCounterProposal(pendingAlt.id, message, fields);
      if (result.success) {
        return {
          text: result.patientMessage || `✍️ I've sent your suggestion (${result.timeText}) to the clinic. We'll let you know once they confirm!`,
          source: 'hardcoded',
          cost_saved: 1,
          latency_ms: Date.now() - startTime
        };
      }
      return {
        text: `❌ Sorry, I couldn't send your suggestion. ${result.error || 'Please try again or call us directly.'}`,
        source: 'hardcoded',
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    }
  }
  
  // ── STEP 0b: bare CONFIRM against an upcoming confirmed booking ─────
  // v2.5.37 (Ash UVT, Dec 6): patient replied "CONFIRM" to the 24h
  // reminder ~2h later; conversation state had expired back to IDLE, so
  // the message fell through to the LLM, which answered with a generic
  // greeting / "please clarify what you would like to confirm". A short
  // confirmation with no active flow AND a confirmed upcoming booking now
  // gets a deterministic acknowledgment instead.
  // Guards (ALL must hold, else normal routing):
  //   • ≤2 words + isConfirmation — "confirm my booking for tomorrow"
  //     (3+ words) still falls through to intent routing;
  //   • state === IDLE — booking-flow YES (AWAITING_* states) and
  //     cancel-YES (cancel_pending, intercepted in bot-engine before the
  //     router) never reach this gate;
  //   • a CONFIRMED booking today-or-later exists for THIS clinic —
  //     otherwise we would falsely tell the patient "you're all set".
  const trimmedMsg = String(message || '').trim();
  if (isConfirmation(trimmedMsg) && trimmedMsg.split(/\s+/).length <= 2 && clinicConfig?.id) {
    const confirmGateState = getState(phone);
    if (confirmGateState.state === BOOKING_STATES.IDLE) {
      try {
        const db = require('../supabase/client');
        const sgToday = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' });
        const { data: upcoming } = await db.supabase
          .from('appointments')
          .select('customer_name, service, appointment_date, appointment_time')
          .eq('customer_phone', phone)
          .eq('client_id', clinicConfig.id) // DATA ISOLATION
          .eq('status', 'confirmed')
          .gte('appointment_date', sgToday)
          .order('appointment_date', { ascending: true })
          .order('appointment_time', { ascending: true })
          .limit(1);
        if (upcoming && upcoming.length > 0) {
          const appt = upcoming[0];
          const { formatBookingDateTime } = require('../utils/date-helpers');
          const when = formatBookingDateTime(appt.appointment_date, appt.appointment_time);
          const svc = appt.service ? `${appt.service} appointment` : 'appointment';
          const who = appt.customer_name ? `, ${appt.customer_name}` : '';
          console.log(`[SMART_ROUTER] STEP 0b: bare CONFIRM acknowledged (${appt.appointment_date} ${String(appt.appointment_time || '').slice(0, 5)})`);
          return {
            text: `You're all set${who}! Your ${svc} at ${clinicConfig.name || 'the clinic'} is confirmed for ${when}. See you then! If anything changes, just reply RESCHEDULE.`,
            source: 'hardcoded',
            intents: ['confirm_ack'],
            cost_saved: 1,
            latency_ms: Date.now() - startTime
          };
        }
      } catch (e) {
        console.error('[SMART_ROUTER] STEP 0b confirm-gate error (falling through to normal routing):', e.message);
      }
    }
  }

  // ── STEP 1: Check conversation state ────────────────────────────
  const currentState = getState(phone);
  
  // ── CRITICAL ORDER: Booking state BEFORE multi-intent confirm ──
  // The multi-intent confirm handler calls resetIdle() in its else branch,
  // which would destroy all collected booking data (date, time, treatment).
  // Booking states must be checked first to preserve the state machine.
  
  // Handle booking flow states
  if (isBookingState(currentState.state)) {
    return await handleBookingFlow(message, clinicConfig, patientPhone, currentState, conversationHistory, startTime);
  }
  
  // (v2.5.29: the MULTI_INTENT_CONFIRM state branch was removed with the
  // gate — no state is ever set to it anymore, and stale states from
  // before the deploy simply fall through to normal processing.)
  
  // ── STEP 1c: IDLE compare / what-is → deterministic menu-data answer ──
  // Comparisons aren't only asked mid-booking — patients fire them right
  // after "Hi" or while browsing the catalog (Ash, v2.2.2). Same builder as
  // the mid-flow escape: menu data only (name/duration/price/description),
  // no LLM, so the medical red-line sanitizer cannot misfire on a factual
  // comparison. Fires only when ≥1 of THIS clinic's services is named —
  // anything else falls through to normal intent routing untouched.
  if (!forcedIntents) {
    const COMPARE_OR_INFO_RE = /\bdifferences?\s+between\b|\bcompar(?:e|ing|ison)\b|\bversus\b|\bvs\.?\s|\bwhich\s+(?:one|treatment|service)\b[^?]*(?:better|best|differ)|^(?:what|what's|whats)\s+(?:is|are)\s|^how\s+does\s+\w+\s+work/i;
    if (COMPARE_OR_INFO_RE.test(message)) {
      const menuServices = clinicConfig.config?.services || clinicConfig.services || [];
      const mentioned = findMentionedServices(message, menuServices);
      if (mentioned.length > 0) {
        const text = buildCompareAnswer(mentioned);
        let footer = null;
        try {
          const { withActionFooter } = require('./bot-engine');
          footer = withActionFooter(text, clinicConfig, [], null);
        } catch (e) {
          console.error('[SMART_ROUTER] footer attach failed:', e.message);
        }
        return {
          text,
          source: 'hardcoded',
          intents: ['treatment_info'],
          cost_saved: 1,
          latency_ms: Date.now() - startTime,
          whatsappInteractive: footer || undefined
        };
      }
    }
  }

  // ── STEP 1b: Check conversation freshness (1-hour inactivity rule) ──
  // Greeting only fires if: (a) first ever message, OR (b) last message >1hr ago
  const ONE_HOUR_MS = 60 * 60 * 1000;
  const now = Date.now();
  let lastMessageTime = 0;
  if (conversationHistory.length > 0) {
    // conversationHistory items may have a 'timestamp' or we use current time
    lastMessageTime = conversationHistory[conversationHistory.length - 1].timestamp || now;
  }
  const timeSinceLastMessage = now - lastMessageTime;
  const isFirstContact = conversationHistory.length === 0;
  const isRecentConversation = !isFirstContact && timeSinceLastMessage < ONE_HOUR_MS;
  const shouldGreet = isFirstContact || (!isRecentConversation && timeSinceLastMessage >= ONE_HOUR_MS);
  
  if (!isFirstContact) {
    console.log(`[SMART_ROUTER] Conversation gap: ${Math.round(timeSinceLastMessage / 1000)}s (${isRecentConversation ? 'recent' : 'stale'}). Greeting: ${shouldGreet ? 'YES' : 'NO'}`);
  }
  
  // ── STEP 2: Detect intents ──────────────────────────────────────
  // If forcedIntents provided (from interactive button taps), use them directly
  // This bypasses NLP entirely — 100% accuracy for structured interactions.
  let matchedIntents;
  if (forcedIntents) {
    matchedIntents = forcedIntents.map(intent => ({ intent, confidence: 1.0, weight: 1.0 }));
    console.log(`[SMART_ROUTER] Using forced intents from interactive: [${forcedIntents.join(', ')}]`);
  } else {
    matchedIntents = matchIntents(message, conversationHistory, shouldGreet);
  }
  
  // ── STEP 3: Multi-intent handling (v2.5.29 — gate REMOVED) ──────
  // The old multi-intent confirmation gate (the "reply yes to confirm" one)
  // was a pre-multi-bubble artifact: it wasted a round trip, produced
  // garbled text ("pricing for the and" — it parsed "the" as a treatment),
  // and CRASHED on execution (combineResponses assumed string answers;
  // service list/info handlers return interactive card OBJECTS — the
  // combiner's .toLowerCase() threw and the patient got "I'm having
  // trouble right now"). Ash live test 2026-11-14. Now compound questions
  // go straight to the expert system, where v2.5.28 multi-bubble answers
  // each question as its OWN bubble — no confirmation round trip.
  // Single-intent messages keep their $0 hardcoded paths below.
  const confidentIntents = matchedIntents.filter(m => m.confidence >= 0.85);

  const SUBSTANTIVE_INTENTS = ['booking_request', 'pricing_specific', 'pricing_general',
    'service_inquiry', 'service_list', 'treatment_enquiry', 'treatment_info',
    'operating_hours', 'location', 'check_appointment'];
  const substantiveMatches = confidentIntents.filter(m => SUBSTANTIVE_INTENTS.includes(m.intent));

  if (substantiveMatches.length >= 2) {
    console.log(`[SMART_ROUTER] Multi-intent compound (${substantiveMatches.map(m => m.intent).join(', ')}) → expert system (multi-bubble)`);
    return await routeToOpenAI(message, clinicConfig, conversationHistory, matchedIntents, startTime);
  }
  
  // ── STEP 4: Single intent routing ───────────────────────────────
  // confirmation_yes/no are weighted 0.8 by design ("needs context to be
  // meaningful") — the >=0.85 filter above exists for multi-intent gating
  // ONLY. Don't let it swallow a lone confirmation: that's how "Yes please"
  // after a booking offer fell through to the LLM and got a greeting back.
  const primaryIntent = confidentIntents[0]
    || matchedIntents.find(m => m.intent === 'confirmation_yes' || m.intent === 'confirmation_no')
    || null;
  
  // If no intent matched, send to OpenAI
  if (!primaryIntent) {
    return await routeToOpenAI(message, clinicConfig, conversationHistory, [], startTime);
  }
  
  // Check if this should go to OpenAI
  if (AI_ONLY_INTENTS.includes(primaryIntent.intent) || primaryIntent.confidence < 0.7) {
    // BEFORE sending to OpenAI: check if message contains booking fields
    // (date + time or date + treatment) even without explicit booking words
    // e.g., "Next Tue at 9pm for both treatments" → should start booking flow
    const fields = extractBookingFields(message, clinicConfig?.config?.services || []);
    if (fields.date && (fields.time || fields.treatment)) {
      console.log(`[SMART_ROUTER] Message has booking fields (date+${fields.time ? 'time' : 'treatment'}) but intent was '${primaryIntent.intent}', routing to booking flow`);
      return await startBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime);
    }
    // NEW: If message contains treatment + soft booking words ("would like", "want to", "like to do", "do a"), 
    // route to booking even without a date. e.g., "I would like do a chemical peel"
    const lowerMsg = message.toLowerCase();
    const softBookingWords = ['would like', 'want to', 'wanna', 'like to', 'interested in', 'thinking of', 'planning to', 'do a', 'get a', 'have a', 'do some', 'get some'];
    if (fields.treatment && softBookingWords.some(w => lowerMsg.includes(w))) {
      console.log(`[SMART_ROUTER] Message has treatment + soft booking words but intent was '${primaryIntent.intent}', routing to booking flow`);
      return await startBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime);
    }
    return await routeToOpenAI(message, clinicConfig, conversationHistory, matchedIntents, startTime);
  }
  
  // Booking intents → start booking flow
  if (BOOKING_INTENTS.includes(primaryIntent.intent)) {
    return await startBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime);
  }
  
  // Interactive button intents (date/time selections)
  // These bypass normal intent handling and go straight to booking flow
  const INTERACTIVE_BOOKING_INTENTS = ['date_selected', 'time_selected'];
  if (INTERACTIVE_BOOKING_INTENTS.includes(primaryIntent.intent)) {
    return await startBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime);
  }

  // ── SERVICE SELECTED: Show treatment info card ─────────────────────
  // When user taps a treatment from ANY list (welcome or category),
  // show the treatment info card with Book This / Add Another / Back to List.
  if (primaryIntent.intent === 'service_selected') {
    const treatmentName = message;
    const services = clinicConfig.config?.services || [];
    const matchedService = matchServiceByName(services, treatmentName);
    
    if (matchedService) {
      // Get current selected treatments from state (preserve basket)
      const { getState } = require('./conversation-state');
      const currentState = getState(patientPhone);
      const selectedTreatments = currentState.data?.selectedTreatments || [];
      
      // Set state to TREATMENT_INFO so Book This / Add Another work correctly
      setState(patientPhone, BOOKING_STATES.TREATMENT_INFO, {
        ...currentState.data,
        selectedTreatment: matchedService.name,
        selectedTreatments
      });
      
      const { getTreatmentInfoCard } = require('./whatsapp-interactive');
      return {
        text: `*${matchedService.name}*, ${matchedService.price || ''} ${matchedService.duration ? matchedService.duration + 'min' : ''}\n\n${matchedService.description || 'Tap an option to proceed.'}`,
        source: 'hardcoded',
        intents: ['treatment_info'],
        cost_saved: 1,
        latency_ms: Date.now() - startTime,
        whatsappInteractive: getTreatmentInfoCard(matchedService, selectedTreatments.length)
      };
    }
    
    // Fallback: treatment not found, show category selection
    return showCategorySelection(clinicConfig, startTime);
  }

  // ── BOOK SELECTED: Proceed with all selected treatments ─────────
  if (primaryIntent.intent === 'book_selected') {
    const { getState } = require('./conversation-state');
    const current = getState(patientPhone);
    const selectedTreatments = current.data?.selectedTreatments || [];
    
    // If date+time already collected, skip straight to confirmation
    if (current.data?.date && current.data?.time && selectedTreatments.length > 0) {
      return await buildConfirmationResponse(clinicConfig, patientPhone, current.data.date, current.data.time, selectedTreatments, startTime);
    }
    
    const primaryTreatment = selectedTreatments[0] || message;
    return await startBookingFlow(
      primaryTreatment,
      clinicConfig,
      patientPhone,
      conversationHistory,
      startTime
    );
  }

  // ── QUICK CONSULT: chiro first-visit shortcut → straight to dates ──
  if (primaryIntent.intent === 'quick_book_consultation') {
    return await startConsultQuickBook(clinicConfig, patientPhone, conversationHistory, startTime);
  }

  // ── BACK TO CATEGORIES: nav row on the treatments list ──────────
  if (primaryIntent.intent === 'back_to_categories') {
    if (patientPhone) setState(patientPhone, BOOKING_STATES.SELECTING_CATEGORY, {});
    return showCategorySelection(clinicConfig, startTime);
  }

  // ── ADD TREATMENT: Show categories again ─────────────────────────
  if (primaryIntent.intent === 'add_treatment') {
    return showCategorySelection(clinicConfig, startTime);
  }

  // Category selection from interactive list — show treatments in that category
  if (primaryIntent.intent === 'category_selected') {
    const catId = message; // The category name from button tap (e.g., "Other", "Injectables")
    const services = clinicConfig.config?.services || [];
    
    const categoryServices = services.filter(s => getCategory(s) === catId);
    
    if (categoryServices.length > 0) {
      // v2.3.1: preserve any date/time already collected — browsing a
      // category mid-flow must not wipe them.
      const { getState: _getStateCat } = require('./conversation-state');
      const priorCat = _getStateCat(patientPhone)?.data || {};
      setState(patientPhone, BOOKING_STATES.AWAITING_TREATMENT, {
        ...priorCat,
        category: catId,
        categoryServices: categoryServices.map(s => s.name)
      });
      const { getTreatmentsByCategoryMessage } = require('./whatsapp-interactive');
      return {
        text: `Here are our ${catId} treatments:`,
        source: 'hardcoded',
        intents: ['category_selected'],
        cost_saved: 1,
        latency_ms: Date.now() - startTime,
        whatsappInteractive: getTreatmentsByCategoryMessage(catId, categoryServices)
      };
    }
    // If no services matched, fall through to show category selection
    return showCategorySelection(clinicConfig, startTime);
  }
  
  // ── STEP 4b: Handle context-dependent intents ───────────────────
  // These require looking at conversation history to determine meaning
  
  if (primaryIntent.intent === 'confirmation_yes') {
    const contextResponse = await handleConfirmationYes(message, clinicConfig, patientPhone, conversationHistory, startTime);
    if (contextResponse) return contextResponse;
  }
  
  if (primaryIntent.intent === 'confirmation_no') {
    const contextResponse = handleConfirmationNo(message, clinicConfig, patientPhone, conversationHistory, startTime);
    if (contextResponse) return contextResponse;
  }
  
  if (primaryIntent.intent === 'clarification') {
    const contextResponse = handleClarification(message, clinicConfig, patientPhone, conversationHistory, startTime);
    if (contextResponse) return contextResponse;
  }

  // ── STEP 4c: Edit/reschedule with NO active booking state ──────────
  // The summary card's Edit button (confirm_change → 'correction') and typed
  // "change my booking" arrive here when the patient is idle (e.g. after the
  // booking was already created). Open the edit menu on their actual upcoming
  // booking instead of falling through to an LLM shrug.
  if (primaryIntent.intent === 'correction' || primaryIntent.intent === 'reschedule_request') {
    const editResponse = await startEditBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime);
    if (editResponse) return editResponse;
    // No editable booking found — fall through to normal handlers
  }

  // v2.3.5: typed detail edits ("edit my handphone number") skip the menu
  // and go straight to the name/phone prompt, with booking context intact.
  if (primaryIntent.intent === 'edit_details_request') {
    const editResponse = await startEditBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime, { directNamePhone: true });
    if (editResponse) return editResponse;
    // No editable booking found — fall through to normal handlers
  }

  // ── STEP 5: Hardcoded handler ───────────────────────────────────
  try {
    const response = await executeHandler(primaryIntent.intent, {
      message,
      clinicConfig,
      patientPhone,
      params: primaryIntent.params,
      conversationHistory
    });
    
    if (response) {
      // Handle both string responses and object responses (with whatsappInteractive)
      const responseText = typeof response === 'string' ? response : (response.text || '');
      const whatsappInteractive = typeof response === 'object' ? response.whatsappInteractive : null;
      console.log(`[SMART_ROUTER] Handler response type=${typeof response}, hasText=${!!responseText}, hasInteractive=${!!whatsappInteractive}`);
      
      // Check if the response offers booking assistance — if so, set BOOKING_OFFERED state
      // so a subsequent "Yes" from the patient enters the booking flow instead of resetting
      const bookingOfferPhrases = [
        'would you like me to assist you with booking',
        'would you like to book',
        'would you like me to help you book',
        'shall i help you book',
        'would you like to schedule',
        'would you like me to check availability',
        'would you like to make a booking',
        'i can help you book',
        'i can help you schedule',
        'book a consultation',
        'book an appointment',
        'interested in booking',
        'help you book',
        'help you schedule'
      ];
      const lowerResponse = responseText.toLowerCase();
      if (bookingOfferPhrases.some(phrase => lowerResponse.includes(phrase))) {
        // Extract any booking data from the conversation that we might need
        const existingData = getState(patientPhone).data || {};
        setState(patientPhone, BOOKING_STATES.BOOKING_OFFERED, existingData);
        console.log(`[SMART_ROUTER] Set BOOKING_OFFERED state for ${patientPhone.slice(-4)} (response contained booking offer)`);
      }
      
      const result = {
        text: responseText,
        source: 'hardcoded',
        intents: [primaryIntent.intent],
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
      if (whatsappInteractive) {
        result.whatsappInteractive = whatsappInteractive;
      }
      return result;
    }
  } catch (err) {
    console.error(`[SMART_ROUTER] Handler error for ${primaryIntent.intent}:`, err.message);
  }
  
  // Fallback to OpenAI if hardcoded handler fails
  return await routeToOpenAI(message, clinicConfig, conversationHistory, matchedIntents, startTime);
}

// ─── CONTEXT-DEPENDENT INTENT HANDLERS ───────────────────────────

// ─── EDIT EXISTING BOOKING FLOW ──────────────────────────────────
// Patient wants to change an EXISTING booking (idle state): show the edit
// menu preloaded with their soonest upcoming booking. Selections route
// through EDITING_BOOKING → the normal booking states, and attemptBooking
// UPDATES the row in place when data.editBookingId is present (setState
// merges, so the edit context survives every state transition).
async function startEditBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime, opts = {}) {
  if (!patientPhone) return null;
  try {
    const { supabase } = require('../supabase/client');
    const { getTodaySG, formatDateStrDisplay, normalizeTimeStr } = require('../utils/date-helpers');
    const clinicId = clinicConfig.id || clinicConfig.client_id;
    const phoneDigits = String(patientPhone).replace(/\D/g, '');
    const { data: appts, error } = await supabase
      .from('appointments')
      .select('*')
      .eq('client_id', clinicId)
      .eq('customer_phone', phoneDigits)
      .in('status', ['pending', 'confirmed', 'pending_alternative'])
      .gte('appointment_date', getTodaySG())
      .order('appointment_date', { ascending: true })
      .order('appointment_time', { ascending: true })
      .limit(1);
    if (error || !appts || appts.length === 0) return null;

    const appt = appts[0];
    const treatments = (appt.service || '').split(' + ').filter(Boolean);
    const editStateData = {
      editBookingId: appt.id,
      editOriginal: { date: appt.appointment_date, time: appt.appointment_time, service: appt.service },
      date: appt.appointment_date,
      time: normalizeTimeStr(appt.appointment_time),
      treatment: treatments[0] || appt.service,
      treatments: treatments.length > 0 ? treatments : [appt.service],
      name: appt.customer_name,
      phone: appt.customer_phone,
    };
    const contextLine = `Your next booking is ${formatDateStrDisplay(appt.appointment_date)} at ${normalizeTimeStr(appt.appointment_time)}hrs, ${treatments.join(' + ') || appt.service}.`;

    // v2.3.5: detail-edit phrases ("edit my handphone number") skip the menu —
    // the patient already told us WHAT they want to change.
    if (opts.directNamePhone) {
      setState(patientPhone, BOOKING_STATES.AWAITING_NAMEPHONE, editStateData);
      return {
        text: `${contextLine}\n\nPlease provide your updated name and phone number (e.g. "Tom Hands, 81234567"), if only one is changing, just give me that one.`,
        source: 'hardcoded',
        intents: ['edit_booking'],
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    }

    setState(patientPhone, BOOKING_STATES.EDITING_BOOKING, editStateData);
    const { getEditMenuButtons } = require('./whatsapp-interactive');
    const body = `No problem! ${contextLine}\n\nWhat would you like to change?`;
    return {
      text: body,
      source: 'hardcoded',
      intents: ['edit_booking'],
      cost_saved: 1,
      latency_ms: Date.now() - startTime,
      whatsappInteractive: getEditMenuButtons(body)
    };
  } catch (err) {
    console.error('[EDIT_FLOW] startEditBookingFlow error:', err.message);
    return null;
  }
}

async function handleConfirmationYes(message, clinicConfig, patientPhone, conversationHistory, startTime) {
  // Look at the LAST AI message to understand what the user is confirming
  if (!conversationHistory || conversationHistory.length === 0) return null;
  
  const lastAiMessage = conversationHistory[conversationHistory.length - 1]?.ai?.toLowerCase() || '';
  
  // CHANGE/EDIT OFFER takes precedence: "Would you like to make any changes
  // to this?", a "yes" here means EDIT the existing booking, not book anew.
  const isChangeOffer = lastAiMessage.includes('make any changes') || lastAiMessage.includes('make changes')
    || lastAiMessage.includes('change your') || lastAiMessage.includes('change the') || lastAiMessage.includes('change this')
    || lastAiMessage.includes('edit') || lastAiMessage.includes('reschedule') || lastAiMessage.includes('modify');
  if (isChangeOffer) {
    const editResponse = await startEditBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime);
    if (editResponse) return editResponse;
    // No upcoming booking found — fall through to normal handling
  }
  
  // Check what the bot last asked/offered. NOTE: must be an offer TO BOOK —
  // the bare substring 'book' also matches 'treatments booked', which is how
  // a yes to a change-offer used to launch a fresh booking flow by mistake.
  const isBookingOffer = /would you like (me )?to (book|arrange|schedule)|shall i (book|arrange|schedule)|like to (book|schedule|make a booking)|interested in booking|want to book|ready to book|help you (book|schedule)|book a consultation|book an appointment|would you like to schedule/.test(lastAiMessage);
  const isServiceOffer = lastAiMessage.includes('treatment') || lastAiMessage.includes('service') || lastAiMessage.includes('offer');
  const isPricingOffer = lastAiMessage.includes('price') || lastAiMessage.includes('cost');
  const isDateAsked = lastAiMessage.includes('what date') || lastAiMessage.includes('when') || lastAiMessage.includes('what day');
  
  if (isDateAsked || isBookingOffer) {
    // Start the booking flow
    return startBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime);
  }
  
  if (isServiceOffer) {
    // Show full detailed service list
    const services = clinicConfig.config?.services || [];
    const serviceList = services.map(s => {
      const price = s.price ? ` (${s.price}${s.price_unit ? '/' + s.price_unit : ''})` : '';
      const duration = s.duration ? `, ${s.duration}min${s.duration > 1 ? 's' : ''}` : '';
      const desc = s.description ? `: ${s.description}` : '';
      return `• ${s.name}${price}${duration}${desc}`;
    }).join('\n');
    return {
      text: `Here are our treatments:\n${serviceList}\n\nWhich one interests you?`,
      source: 'hardcoded',
      intents: ['confirmation_yes'],
      cost_saved: 1,
      latency_ms: Date.now() - startTime
    };
  }
  
  if (isPricingOffer) {
    const services = clinicConfig.config?.services || [];
    const serviceList = services.map(s => {
      const price = s.price ? ` (${s.price}${s.price_unit ? '/' + s.price_unit : ''})` : '';
      const duration = s.duration ? `, ${s.duration}min${s.duration > 1 ? 's' : ''}` : '';
      const desc = s.description ? `: ${s.description}` : '';
      return `• ${s.name}${price}${duration}${desc}`;
    }).join('\n');
    return {
      text: `Sure! Here's our pricing:\n${serviceList}`,
      source: 'hardcoded',
      intents: ['confirmation_yes'],
      cost_saved: 1,
      latency_ms: Date.now() - startTime
    };
  }
  
  // Default: generic positive acknowledgment
  return {
    text: "Great! What can I help you with?",
    source: 'hardcoded',
    intents: ['confirmation_yes'],
    cost_saved: 1,
    latency_ms: Date.now() - startTime
  };
}

function handleConfirmationNo(message, clinicConfig, patientPhone, conversationHistory, startTime) {
  return {
    text: "No problem! Let me know if you need anything else.",
    source: 'hardcoded',
    intents: ['confirmation_no'],
    cost_saved: 1,
    latency_ms: Date.now() - startTime
  };
}

function handleClarification(message, clinicConfig, patientPhone, conversationHistory, startTime) {
  // "Such as?", "Like what?" — show the full detailed service list
  const services = clinicConfig.config?.services || [];
  if (services.length === 0) return null;
  
  const serviceList = services.map(s => {
    const price = s.price ? ` (${s.price}${s.price_unit ? '/' + s.price_unit : ''})` : '';
    const duration = s.duration ? `, ${s.duration}min${s.duration > 1 ? 's' : ''}` : '';
    const desc = s.description ? `: ${s.description}` : '';
    return `• ${s.name}${price}${duration}${desc}`;
  }).join('\n');
  
  return {
    text: `Here are all our treatments:\n${serviceList}\n\nWhich one would you like to know more about?`,
    source: 'hardcoded',
    intents: ['clarification'],
    cost_saved: 1,
    latency_ms: Date.now() - startTime
  };
}

// ─── MULTI-INTENT CONFIRMATION — REMOVED v2.5.29 ─────────────────
// handleMultiIntentConfirmation / executeMultiIntents / combineResponses
// were deleted with the gate (see STEP 3 above). Compound questions route
// to the expert system, which answers each intent as its own bubble.

// ─── BOOKING STATE MACHINE ───────────────────────────────────────

function isBookingState(state) {
  return [
    BOOKING_STATES.BOOKING_OFFERED,
    BOOKING_STATES.AWAITING_DATE,
    BOOKING_STATES.AWAITING_TIME,
    BOOKING_STATES.AWAITING_TREATMENT,
    BOOKING_STATES.SELECTING_CATEGORY,
    BOOKING_STATES.TREATMENT_INFO,
    BOOKING_STATES.EDITING_BOOKING,
    BOOKING_STATES.AWAITING_NAME,
    BOOKING_STATES.AWAITING_PHONE,
    BOOKING_STATES.AWAITING_NAMEPHONE,
    BOOKING_STATES.AWAITING_CONFIRMATION,
    BOOKING_STATES.READY_TO_BOOK,
    BOOKING_STATES.AWAITING_RESUME,
  ].includes(state);
}

async function startBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime) {
  // Defensive: ensure message is a string
  if (typeof message !== 'string') {
    console.error(`[START_BOOKING] Expected string message, got ${typeof message}:`, message);
    message = String(message || '');
  }

  // Handle "Other Time" / "Other Date" button taps
  const msgLower = message.toLowerCase().trim();
  if (msgLower === 'other time' || msgLower.includes('need a different time') || msgLower.includes('different time')) {
    const existingState = getState(patientPhone);
    setState(patientPhone, BOOKING_STATES.AWAITING_TIME, existingState?.data || {});
    return { text: "What time would you prefer? (e.g., '2pm', 'morning', or '3:30pm')", source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }
  if (msgLower === 'other date' || msgLower.includes('need a different date') || msgLower.includes('different date')) {
    const existingState = getState(patientPhone);
    setState(patientPhone, BOOKING_STATES.AWAITING_DATE, existingState?.data || {});
    return { text: "What date would you prefer? (e.g., 'next Tuesday' or 'September 15')", source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }

  // v2.4.1 [BOTH]: services must be available BEFORE extraction — calling
  // extractBookingFields without them dropped matching to an aesthetic-only
  // keyword fallback, so chiro phrases like "consultation" or "spine
  // adjustment" never resolved to a service and fell through to categories.
  const services = clinicConfig.config?.services || [];

  // Try to extract all booking fields from the initial message
  const fields = extractBookingFields(message, services);

  // ── VALIDATE: Reject past dates in free-text bookings ────────────
  if (fields.date) {
    const { isDateInPast } = require('../utils/date-helpers');
    if (isDateInPast(fields.date)) {
      const todaySG = new Date().toLocaleDateString('en-SG', { timeZone: 'Asia/Singapore', weekday: 'long', day: 'numeric', month: 'short' });
      return {
        text: `I'm sorry, I'm not able to book for ${fields.date} as that date has already passed. Today is ${todaySG}. Please choose a future date.`,
        source: 'hardcoded',
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    }
  }

  // Check for existing multi-treatment selection in state
  const { getState: _getStateForBooking } = require('./conversation-state');
  const existingState = _getStateForBooking(patientPhone);
  const existingSelected = existingState.data?.selectedTreatments || [];

  // Normalize treatments: use selectedTreatments from state if available, else extract from message
  let treatments = existingSelected.length > 0
    ? existingSelected
    : (fields.treatments || (fields.treatment ? [fields.treatment] : []));

  // CRITICAL: If no treatment extracted from fields, try matching message against service names
  if (treatments.length === 0 && services.length > 0) {
    const matchedService = matchServiceByName(services, message);
    if (matchedService) {
      treatments = [matchedService.name];
    }
  }

  // Deduplicate
  treatments = [...new Set(treatments)];

  const treatmentNames = treatments.map(t => {
    const svc = services.find(s => s.name.toLowerCase() === t.toLowerCase());
    return svc ? svc.name : t;
  });
  const primaryTreatment = treatmentNames[0] || fields.treatment;

  if (fields.date && fields.time && primaryTreatment) {
    // All fields provided in first message — show confirmation summary before booking
    setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, {
      date: fields.date,
      time: fields.time,
      treatment: primaryTreatment,
      treatments: treatmentNames
    });
    return await buildConfirmationResponse(clinicConfig, patientPhone, fields.date, fields.time, treatmentNames, startTime);
  }

  // Start state machine
  if (fields.date) {
    if (fields.time) {
      if (primaryTreatment) {
        // Treatment already known + date + time — show confirmation summary before booking
        setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, {
          date: fields.date,
          time: fields.time,
          treatment: primaryTreatment,
          treatments: treatmentNames
        });
        return await buildConfirmationResponse(clinicConfig, patientPhone, fields.date, fields.time, treatmentNames, startTime);
      }
      // v2.4.0: validate the requested slot BEFORE saying it "works" — a
      // blocked/holiday slot previously got a cheerful confirmation here and
      // the patient only found out at the confirm card (or never).
      try {
        const { validateBookingSlot } = require('./availability-engine');
        const gate = await validateBookingSlot(clinicConfig.id, fields.date, fields.time, clinicConfig.config?.appointment_duration_minutes || 60, clinicConfig);
        if (!gate.ok) {
          console.log(`[START_BOOKING] date+time gate BLOCKED, ${fields.date} ${fields.time}: ${gate.reason}`);
          return await slotRefusalResponse(clinicConfig, patientPhone, fields.date, fields.time, treatmentNames, gate, startTime);
        }
      } catch (gateErr) {
        console.error('[START_BOOKING] date+time gate failed (fail-open):', gateErr.message);
        try {
          const { notifyAdmin } = require('../monitoring/audit-system');
          await notifyAdmin(`⚠️ Booking gate ERROR (fail-open), date+time pre-check threw for clinic ${clinicConfig.id} on ${fields.date} ${fields.time}: ${gateErr.message}`);
        } catch { /* alerting must never break booking */ }
      }
      setState(patientPhone, BOOKING_STATES.AWAITING_TREATMENT, { date: fields.date, time: fields.time });
      const { formatDateStrDisplay: _fmtD1 } = require('../utils/date-helpers');
      return { text: `Great, ${_fmtD1(fields.date)} at ${fields.time} works. Which treatment are you looking for?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
    }
    if (primaryTreatment) {
      setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { date: fields.date, treatment: primaryTreatment, treatments: treatmentNames });
      // Show available time slots as buttons
      try {
        const { getAvailableSlots } = require('./availability-engine');
        const avail = await getAvailableSlots(clinicConfig.id, fields.date, treatmentNames, clinicConfig);
        if (avail.available && avail.slots.length > 0) {
          const { getTimeSlotButtons } = require('./whatsapp-interactive');
          const bodyTxt = `Here are available times on ${fields.date}:${windowsLineFor(avail.slots, treatmentNames, clinicConfig.config?.services || clinicConfig.services) || `\n🕐 ${avail.operatingHours}`}`;
          return {
            text: bodyTxt,
            source: 'hardcoded',
            cost_saved: 1,
            latency_ms: Date.now() - startTime,
            whatsappInteractive: getTimeSlotButtons(avail.slots, avail.operatingHours, bodyTxt, fields.date)
          };
        }
        // v2.4.0: day has no room (closed / holiday / blocked / capped) —
        // refuse honestly with next-date buttons instead of "noted ✓", which
        // previously invited the patient to type a time into a dead day.
        console.log(`[START_BOOKING] date gate BLOCKED, ${fields.date}: ${avail.reason || 'no slots'}`);
        return await slotRefusalResponse(clinicConfig, patientPhone, fields.date, null, treatmentNames,
          { reason: avail.reason || `${fields.date} is fully booked` }, startTime);
      } catch (availErr) {
        console.error(`[START_BOOKING] getAvailableSlots error: ${availErr.message}`);
        try {
          const { notifyAdmin } = require('../monitoring/audit-system');
          await notifyAdmin(`⚠️ Booking gate ERROR (fail-open), day-level availability check threw for clinic ${clinicConfig.id} on ${fields.date}: ${availErr.message}`);
        } catch { /* alerting must never break booking */ }
      }
      return { text: `${require('../utils/date-helpers').formatDateStrDisplay(fields.date)} noted ✓ What time would you prefer?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
    }
    // v2.4.0: even with no treatment chosen yet, a fully-out day (closed /
    // holiday / blocked / capped) must be refused HERE, not acknowledged
    // with "noted ✓" and re-discovered at the confirm card.
    setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { date: fields.date });
    try {
      const { getAvailableSlots } = require('./availability-engine');
      const avail = await getAvailableSlots(clinicConfig.id, fields.date, treatmentNames, clinicConfig);
      if (!avail.available || avail.slots.length === 0) {
        console.log(`[START_BOOKING] date-only gate BLOCKED, ${fields.date}: ${avail.reason || 'no slots'}`);
        return await slotRefusalResponse(clinicConfig, patientPhone, fields.date, null, treatmentNames,
          { reason: avail.reason || `${fields.date} is fully booked` }, startTime);
      }
    } catch (availErr) {
      console.error(`[START_BOOKING] date-only availability check error (fail-open): ${availErr.message}`);
      try {
        const { notifyAdmin } = require('../monitoring/audit-system');
        await notifyAdmin(`⚠️ Booking gate ERROR (fail-open), date-only availability check threw for clinic ${clinicConfig.id} on ${fields.date}: ${availErr.message}`);
      } catch { /* alerting must never break booking */ }
    }
    return { text: `${require('../utils/date-helpers').formatDateStrDisplay(fields.date)} noted ✓ What time would you prefer?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }

  if (fields.time) {
    if (primaryTreatment) {
      setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { time: fields.time, treatment: primaryTreatment, treatments: treatmentNames });
      return { text: `${fields.time} works. Which date would you like?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
    }
    setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { time: fields.time });
    return { text: `${fields.time} works. Which date would you like?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }

  if (primaryTreatment) {
    setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { treatment: primaryTreatment, treatments: treatmentNames });
    // Show date buttons with available dates
    try {
      const { getNextAvailableDates } = require('./availability-engine');
      const { getDateButtonOptions } = require('./whatsapp-interactive');
      const dateOptions = await getNextAvailableDates(clinicConfig.id, treatmentNames, clinicConfig, 3);
      if (dateOptions.length > 0) {
        return {
          text: `${treatmentNames.length > 1 ? treatmentNames.join(' + ') : primaryTreatment}, lovely choice! When would you like to come in?`,
          source: 'hardcoded',
          cost_saved: 1,
          latency_ms: Date.now() - startTime,
          whatsappInteractive: getDateButtonOptions(dateOptions)
        };
      }
    } catch (availErr) {
      console.error(`[START_BOOKING] getNextAvailableDates error (treatment=${primaryTreatment}): ${availErr.message}`);
    }
    return { text: `${treatmentNames.length > 1 ? treatmentNames.join(' + ') : primaryTreatment}, lovely choice! Which date works for you? (e.g. 'next Tuesday' or 'July 15')`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }

  // No fields extracted — v2.3.1: SERVICE FIRST, then date, then time.
  // (Previously date-first: duration was unknown at date selection, so time
  // slots couldn't be offered as buttons and the flow felt disjointed.)
  setState(patientPhone, BOOKING_STATES.SELECTING_CATEGORY, {});
  const catEntry = showCategorySelection(clinicConfig, startTime);
  return { ...catEntry, intents: ['booking_request'] };
}

// ─── OPENING HOURS VALIDATION ────────────────────────────────────
// Returns { isOpen, openTime, closeTime, reason } for a given date+time
/**
 * Patient-facing reason a requested day/time can't be honored.
 * CRITICAL: whenever whatsappInteractive is attached, the plain reply text is
 * NOT delivered to the patient (sendWhatsAppReply sends the interactive payload
 * instead) — so this reason MUST be passed as the interactive body (customBody)
 * or the patient just sees generic buttons with no idea why.
 */
function slotRejectReason(dateStr, timeStr, v) {
  const { getDayNameSafe, formatDateStrDisplay } = require('../utils/date-helpers');
  const dayName = dateStr ? getDayNameSafe(dateStr) : '';
  const displayDate = dateStr ? formatDateStrDisplay(dateStr) : '';
  if (v?.reason && /closed/i.test(v.reason)) {
    return `Sorry, we're closed on ${dayName}s.`;
  }
  if (timeStr && v?.openTime && v?.closeTime) {
    const baseMsg = `Sorry, our hours on ${displayDate} are ${v.openTime}–${v.closeTime}, ${timeStr} won't work.`;
    // v2.3.2: duration overrun — name the actual latest start, not just failure
    if (v.latestStart) return `${baseMsg} A ${v.durationMin}-min session would need to start by ${v.latestStart}.`;
    return baseMsg;
  }
  if (timeStr && displayDate) {
    return `Sorry, ${timeStr} on ${displayDate} won't work.`;
  }
  return null;
}

/**
 * Sum service durations for a list of treatment names (multi-treatment aware).
 * Returns 0 when the list is empty — callers treat 0 as "duration unknown"
 * and fall back to start-only validation (the hard gate in
 * availability-engine.validateBookingSlot still protects every write).
 */
function totalDurationFor(treatmentNames, services) {
  if (!treatmentNames || treatmentNames.length === 0) return 0;
  let sum = 0;
  for (const t of treatmentNames) {
    const tl = String(t).toLowerCase();
    const svc = (services || []).find(s => {
      const sl = (s.name || '').toLowerCase();
      return sl === tl || sl.includes(tl) || tl.includes(sl);
    });
    sum += parseInt(svc?.duration) || 60;
  }
  return sum;
}

/**
 * One-line, duration-aware summary of the day's bookable windows (v2.3.3,
 * [BOTH]). getAvailableSlots slots are already duration-aware, so the windows
 * only cover starts where the FULL session fits — replacing the old bare
 * "🕐 09:00 - 19:00" header that showed clinic hours, not real openings.
 */
function windowsLineFor(slots, treatmentNames, services) {
  const { compactSlotWindows } = require('./availability-engine');
  const wins = compactSlotWindows(slots, 4);
  if (wins.length === 0) return '';
  const dur = totalDurationFor(treatmentNames, services);
  const durTxt = dur > 0 ? ` (${dur} min)` : '';
  return `\n🕐 Openings${durTxt}: ${wins.join(' · ')}`;
}

/** True when the waitlist feature is on for this clinic (config flag wins, column fallback). */
function waitlistEnabledFor(clinicConfig) {
  return !!(clinicConfig?.config?.booking_waitlist_enabled ?? clinicConfig?.booking_waitlist_enabled);
}

/** Waitlist escape hatch appended to dead-end availability messages (v2.3.3, [BOTH]). */
function waitlistHintFor(clinicConfig) {
  return waitlistEnabledFor(clinicConfig)
    ? `\n\n💡 Rather wait for this slot? Reply *waitlist me* and I'll WhatsApp you if it opens.`
    : '';
}

/** 'HH:MM' → 'h:MM AM/PM' (matches the time-button labels). */
function fmtSlot12(t) {
  const [h, m] = String(t).split(':').map(Number);
  const ap = h >= 12 ? 'PM' : 'AM';
  const dh = h > 12 ? h - 12 : (h === 0 ? 12 : h);
  return `${dh}:${String(m).padStart(2, '0')} ${ap}`;
}

function validateBookingTime(dateStr, timeStr, operatingHours, durationMin = 0) {
  if (!operatingHours || !Array.isArray(operatingHours) || !dateStr) {
    return { isOpen: true }; // No hours configured = allow all
  }
  
  // Get day of week from date string (YYYY-MM-DD) — TZ-deterministic.
  // Never new Date(str + 'T00:00:00+08:00').getDay(): on UTC servers (Render)
  // that yields the PREVIOUS day and validates against the wrong hours.
  const { getDayNameSafe } = require('../utils/date-helpers');
  const dayName = getDayNameSafe(dateStr);
  
  // Find operating hours for this day
  let dayEntry = operatingHours.find(h => h.day === dayName);
  
  // Fallback to generic "Public Holidays" if no specific entry
  if (!dayEntry && dayName === 'Sunday') {
    dayEntry = operatingHours.find(h => h.day === 'Sunday');
  }
  if (!dayEntry) {
    return { isOpen: true };
  }
  
  if (!dayEntry.isOpen) {
    return { isOpen: false, openTime: null, closeTime: null, reason: `${dayName}s we're closed` };
  }
  
  if (!timeStr || !dayEntry.open_time || !dayEntry.close_time) {
    return { isOpen: true, openTime: dayEntry.open_time, closeTime: dayEntry.close_time };
  }
  
  // Parse times
  const toMin = (t) => { const [h,m] = t.split(':').map(Number); return h*60+m; };
  try {
    const reqMin = toMin(timeStr);
    const openMin = toMin(dayEntry.open_time);
    const closeMin = toMin(dayEntry.close_time);
    // v2.3.2: when duration is known, the END of the session must fit inside
    // opening hours, not just the start (Ash's UVT Feedback 2: 75-min combo
    // typed at 6pm with 19:00 close passed validation, then failed at Confirm).
    const dur = parseInt(durationMin) || 0;
    const fitsBeforeClose = dur > 0 ? (reqMin + dur <= closeMin) : (reqMin < closeMin);
    const isOpen = reqMin >= openMin && fitsBeforeClose;
    const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const overrun = dur > 0 && reqMin >= openMin && reqMin < closeMin && reqMin + dur > closeMin;
    return {
      isOpen,
      openTime: dayEntry.open_time,
      closeTime: dayEntry.close_time,
      durationMin: dur || undefined,
      latestStart: overrun ? toHHMM(closeMin - dur) : undefined,
      reason: isOpen ? null : (reqMin < openMin ? `We open at ${dayEntry.open_time}` : (overrun ? `A ${dur}-min session would need to start by ${toHHMM(closeMin - dur)}, we close at ${dayEntry.close_time}` : `We close at ${dayEntry.close_time}`))
    };
  } catch {
    return { isOpen: true, openTime: dayEntry.open_time, closeTime: dayEntry.close_time };
  }
}

/**
 * One-line resume offer appended after an answered mid-flow question.
 */
function buildResumeOffer(suspended) {
  const d = suspended.data || {};
  const bits = [];
  // Prefer the LONGEST of treatments/selectedTreatments — the two lists can
  // disagree, and the offer must name everything the patient picked (v2.2.2).
  const lists = [d.treatments, d.selectedTreatments].filter(a => Array.isArray(a) && a.length);
  lists.sort((a, b) => b.length - a.length);
  const names = (lists.length ? lists[0].join(' + ') : d.treatment) || null;
  if (names) bits.push(names);
  if (d.date) bits.push(d.date);
  if (d.time) bits.push(d.time);
  const what = bits.length ? ` (${bits.join(' · ')})` : '';
  return `\n\n📌 Shall we continue with your booking${what}? Reply *yes* to pick up where you left off, or *no* to drop it.`;
}

/**
 * Find services from THIS clinic's menu mentioned in a message (v2.2.1).
 * Patients rarely type the full service name — "spinal decompression" must
 * match "Spinal Decompression Therapy". Match on the full name first, then
 * on progressively shorter word-prefixes (minimum 2 words, so a bare
 * "therapy" or "adjustment" never matches). Parenthetical suffixes ignored.
 */
function findMentionedServices(message, services) {
  const lower = (message || '').toLowerCase();
  const hits = [];
  for (const s of services || []) {
    const name = (s.name || '').toLowerCase().replace(/\s*\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name) continue;
    if (lower.includes(name)) { hits.push(s); continue; }
    const words = name.split(' ');
    for (let len = words.length - 1; len >= 2; len--) {
      if (lower.includes(words.slice(0, len).join(' '))) { hits.push(s); break; }
    }
  }
  return hits;
}

/**
 * Deterministic comparison / what-is answer built from THIS clinic's menu
 * data (v2.2.1). Factual menu comparisons are explicitly allowed — routing
 * them through the LLM lets the medical red-line sanitizer misfire and
 * replace a factual answer with a refusal. Name, duration, price and
 * description only: no diagnosis, no suitability advice.
 */
function buildCompareAnswer(matchedServices) {
  const cards = matchedServices.slice(0, 4).map(s => {
    const bits = [];
    const dur = parseInt(s.duration);
    if (dur) bits.push(`${dur}min`);
    if (s.price) bits.push(s.price);
    const head = `*${s.name}*${bits.length ? ` — ${bits.join(' · ')}` : ''}`;
    return s.description ? `${head}\n${s.description}` : head;
  });
  let out = cards.join('\n\n');
  if (matchedServices.length > 1) {
    out += `\n\nBoth are available here. Which suits you best is something our doctor can advise on during a consultation.`;
  }
  return out;
}

/**
 * Re-issue the prompt for the state the patient was in when they wandered
 * off to ask a question. Each case mirrors the prompt that state normally
 * shows, prefixed with "Let's pick up where we left off."
 */
async function rePromptSuspendedState(clinicConfig, patientPhone, suspended, startTime) {
  const d = suspended.data || {};
  const prefix = "Let's pick up where we left off. ";
  const base = { source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  try {
    // ── SMART RESUME (v2.2.2): treatment + date + time already known → go
    // STRAIGHT to the confirmation card. Never re-ask for data we already
    // hold (Ash: "yes" to pick up must not reconfirm time and date).
    const pickTreatments = (dd) => {
      const cands = [dd.treatments, dd.selectedTreatments].filter(a => Array.isArray(a) && a.length);
      cands.sort((a, b) => b.length - a.length);
      if (cands.length) return cands[0];
      return dd.treatment ? [dd.treatment] : [];
    };
    const knownTreatments = pickTreatments(d);
    if (d.date && d.time && knownTreatments.length > 0 && suspended.state !== BOOKING_STATES.EDITING_BOOKING) {
      setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, { ...d, treatment: knownTreatments[0], treatments: knownTreatments });
      return await buildConfirmationResponse(clinicConfig, patientPhone, d.date, d.time, knownTreatments, startTime);
    }
    switch (suspended.state) {
      case BOOKING_STATES.AWAITING_DATE: {
        const { getNextAvailableDates } = require('./availability-engine');
        const { getDateButtonOptions } = require('./whatsapp-interactive');
        const treatmentNames = d.treatments || (d.treatment ? [d.treatment] : []);
        const dateOptions = await getNextAvailableDates(clinicConfig.id, treatmentNames, clinicConfig, 3);
        if (dateOptions.length > 0) {
          return { ...base, text: `${prefix}Which date works for you?`, whatsappInteractive: getDateButtonOptions(dateOptions) };
        }
        return { ...base, text: `${prefix}Which date would you like? (e.g. "next Tuesday" or "30 Oct")` };
      }
      case BOOKING_STATES.AWAITING_TIME: {
        const { getAvailableSlots } = require('./availability-engine');
        const { getTimeSlotButtons } = require('./whatsapp-interactive');
        const treatmentNames = d.treatments || (d.treatment ? [d.treatment] : []);
        const avail = await getAvailableSlots(clinicConfig.id, d.date, treatmentNames, clinicConfig);
        if (avail.available && avail.slots.length > 0) {
          const wlBody = `${prefix}Here are available times on ${d.date}:${windowsLineFor(avail.slots, treatmentNames, clinicConfig.config?.services || clinicConfig.services) || `\n🕐 ${avail.operatingHours}`}`;
          return { ...base, text: wlBody, whatsappInteractive: getTimeSlotButtons(avail.slots, avail.operatingHours, wlBody, d.date) };
        }
        // Slots disappeared meanwhile — step back to date pick
        setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { date: undefined, time: undefined });
        return await rePromptSuspendedState(clinicConfig, patientPhone,
          { state: BOOKING_STATES.AWAITING_DATE, data: { ...d, date: undefined, time: undefined } }, startTime);
      }
      case BOOKING_STATES.AWAITING_CONFIRMATION:
        return await buildConfirmationResponse(clinicConfig, patientPhone, d.date, d.time, d.treatments || [d.treatment], startTime);
      case BOOKING_STATES.EDITING_BOOKING: {
        const { getEditMenuButtons } = require('./whatsapp-interactive');
        return { ...base, text: `${prefix}What would you like to change?`, whatsappInteractive: getEditMenuButtons(`${prefix}What would you like to change?`) };
      }
      case BOOKING_STATES.AWAITING_TREATMENT: {
        const services = clinicConfig.config?.services || [];
        const { getServiceListMessage } = require('./whatsapp-interactive');
        return { ...base, text: `${prefix}Which treatment would you like?`, whatsappInteractive: getServiceListMessage(services) };
      }
      case BOOKING_STATES.SELECTING_CATEGORY: {
        const catResponse = showCategorySelection(clinicConfig, startTime);
        catResponse.text = `${prefix}${catResponse.text}`;
        return catResponse;
      }
      case BOOKING_STATES.TREATMENT_INFO: {
        // Patient had picked treatment(s) but no date/time yet — re-show the
        // selection card so one tap continues the booking (v2.2.2).
        const menuSvcs = clinicConfig.config?.services || [];
        const names = (d.selectedTreatments && d.selectedTreatments.length
          ? d.selectedTreatments
          : (d.selectedTreatment ? [d.selectedTreatment] : (d.treatment ? [d.treatment] : [])));
        const svcs = names.map(n => menuSvcs.find(s => s.name === n)).filter(Boolean);
        if (svcs.length > 1) {
          const { getMultiTreatmentButtons } = require('./whatsapp-interactive');
          const { sumServicePrices, formatPriceTotal } = require('../utils/price');
          const priceSum = sumServicePrices(svcs);
          const priceText = priceSum.hasPrice ? formatPriceTotal(priceSum.min, priceSum.max) : '';
          let totalDuration = 0;
          for (const svc of svcs) totalDuration += parseInt(svc.duration) || 60;
          return { ...base, text: `${prefix}You had selected ${names.join(' + ')}.`, whatsappInteractive: getMultiTreatmentButtons(svcs, totalDuration, priceText) };
        }
        if (svcs.length === 1) {
          const { getTreatmentInfoCard } = require('./whatsapp-interactive');
          return { ...base, text: `${prefix}You were looking at ${svcs[0].name}.`, whatsappInteractive: getTreatmentInfoCard(svcs[0], 0) };
        }
        return { ...base, text: `${prefix}Which treatment would you like?` };
      }
      case BOOKING_STATES.AWAITING_NAME:
        return { ...base, text: `${prefix}👤 May I have your name for the booking?` };
      case BOOKING_STATES.AWAITING_PHONE:
        return { ...base, text: `${prefix}📞 What's the best phone number for the booking?` };
      case BOOKING_STATES.AWAITING_NAMEPHONE:
        return { ...base, text: `${prefix}Please provide your name and phone number (e.g., "Tom Hands, 81234567"):` };
      default: {
        // Partial data in an unusual state — resume at the first MISSING
        // step instead of shrugging (v2.2.2).
        const tNames = (d.treatments && d.treatments.length ? d.treatments
          : (d.selectedTreatments && d.selectedTreatments.length ? d.selectedTreatments
          : (d.treatment ? [d.treatment] : (d.selectedTreatment ? [d.selectedTreatment] : []))));
        if (tNames.length > 0 && !d.date) {
          setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { treatment: tNames[0], treatments: tNames });
          return await rePromptSuspendedState(clinicConfig, patientPhone,
            { state: BOOKING_STATES.AWAITING_DATE, data: { ...d, treatment: tNames[0], treatments: tNames } }, startTime);
        }
        if (d.date && !d.time) {
          setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { date: d.date });
          return await rePromptSuspendedState(clinicConfig, patientPhone,
            { state: BOOKING_STATES.AWAITING_TIME, data: d }, startTime);
        }
        return { ...base, text: `${prefix}Just tell me the date or treatment and we'll carry on.` };
      }
    }
  } catch (err) {
    console.error('[RESUME] Re-prompt failed:', err.message);
    return { ...base, text: `${prefix}Just tell me the date or treatment and we'll carry on.` };
  }
}

async function handleBookingFlow(message, clinicConfig, patientPhone, currentState, conversationHistory, startTime) {
  // v2.4.1 [BOTH]: pass services so mid-flow treatment mentions
  // ("consultation", "adjustment") resolve against THIS clinic's menu.
  const fields = extractBookingFields(message, clinicConfig?.config?.services || []);
  const data = { ...currentState.data, ...fields };
  const hours = clinicConfig.config?.operating_hours || clinicConfig.operating_hours || [];
  const services = clinicConfig.config?.services || [];
  const msgLower = message.toLowerCase().trim();

  // ── RESUME: a mid-flow question was answered and we offered to continue ──
  if (currentState.state === BOOKING_STATES.AWAITING_RESUME) {
    const suspended = currentState.data?.suspended;
    if (!suspended || !suspended.state) {
      resetIdle(patientPhone);
      return null;
    }
    if (isDenial(message)) {
      resetIdle(patientPhone);
      return { text: "No problem, I've dropped that booking. If you'd like to start fresh, just say so.", source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
    }
    // Restore the suspended flow exactly as it was
    setState(patientPhone, suspended.state, { ...(suspended.data || {}) });
    if (isConfirmation(message) || isAgreement(message)) {
      return await rePromptSuspendedState(clinicConfig, patientPhone, suspended, startTime);
    }
    // Patient skipped the prompt and just continued (e.g. "Tuesday 3pm") —
    // process their message inside the restored state.
    return await handleBookingFlow(message, clinicConfig, patientPhone, getState(patientPhone), conversationHistory, startTime);
  }

  // ── QUICK CONSULT tapped from an old list while in a booking state ──
  // (Gated: for non-enabled clinics the text falls through to normal flow.)
  if ((msgLower === 'i want to book a consultation' || msgLower === 'quick_consult')
      && findConsultService(clinicConfig.config)) {
    return await startConsultQuickBook(clinicConfig, patientPhone, conversationHistory, startTime);
  }

  // ── BACK TO CATEGORIES: nav row or typed. Never bare "back" — chiro
  // treatments legitimately contain that word ("back adjustment"). ──
  if (msgLower === 'back to categories' || msgLower === 'nav_categories'
      || msgLower === 'change category' || msgLower === 'change categories'
      || msgLower === 'different category' || msgLower === 'all categories'
      || msgLower === 'browse categories') {
    setState(patientPhone, BOOKING_STATES.SELECTING_CATEGORY, { ...currentState.data, category: undefined, categoryServices: undefined });
    return showCategorySelection(clinicConfig, startTime);
  }

  // ── VALIDATE: Reject past dates even in free-text booking ────────
  if (data.date) {
    const { isDateInPast } = require('../utils/date-helpers');
    if (isDateInPast(data.date)) {
      const todaySG = new Date().toLocaleDateString('en-SG', { timeZone: 'Asia/Singapore', weekday: 'long', day: 'numeric', month: 'short' });
      return {
        text: `I'm sorry, I'm not able to book for ${data.date} as that date has already passed. Today is ${todaySG}. Please choose a future date.`,
        source: 'hardcoded',
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // GLOBAL ACTION BUTTONS — work from ANY booking state
  // These handle taps on old messages or cross-state button presses
  // ═══════════════════════════════════════════════════════════════

  // ── "Book This" / "Book These" / "Book Now" — proceed with all selected treatments ──
  if (msgLower === 'book_this' || msgLower.includes('book this') || (msgLower.includes('book') && msgLower.includes('this')) ||
      msgLower === 'book_selected' || msgLower.includes('book these') || msgLower.includes('book now') || msgLower === 'book_now') {
    const selectedTreatment = currentState.data?.selectedTreatment;
    const existingSelected = currentState.data?.selectedTreatments || [];
    const allTreatments = [...existingSelected];
    if (selectedTreatment && !allTreatments.includes(selectedTreatment)) {
      allTreatments.push(selectedTreatment);
    }
    const bookData = {
      ...currentState.data,
      treatment: selectedTreatment || allTreatments[0],
      treatments: allTreatments,
      selectedTreatments: allTreatments
    };

    // If date+time already collected (e.g., from initial message), skip straight to confirmation
    if (bookData.date && bookData.time) {
      setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, bookData);
      return await buildConfirmationResponse(clinicConfig, patientPhone, bookData.date, bookData.time, allTreatments, startTime);
    }
    // If only date collected, ask for time
    if (bookData.date && !bookData.time) {
      setState(patientPhone, BOOKING_STATES.AWAITING_TIME, bookData);
      return {
        text: `What time on ${bookData.date} works for you?`,
        source: 'hardcoded',
        intents: ['time_request'],
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    }
    // Otherwise ask for date (original behavior)
    setState(patientPhone, BOOKING_STATES.AWAITING_DATE, bookData);
    const { getDateButtonOptions } = require('./whatsapp-interactive');
    const { getNextAvailableDates } = require('./availability-engine');
    try {
      const dates = await getNextAvailableDates(clinicConfig.id, allTreatments, clinicConfig, 3);
      if (dates.length > 0) {
        return {
          text: `When would you like to come in?`,
          source: 'hardcoded',
          intents: ['date_request'],
          cost_saved: 1,
          latency_ms: Date.now() - startTime,
          whatsappInteractive: getDateButtonOptions(dates)
        };
      }
    } catch (err) {
      console.error(`[GLOBAL_BOOK_THIS] getNextAvailableDates error: ${err.message}`);
    }
    return {
      text: `When would you like to come in? (e.g., 'next Tuesday' or 'September 15')`,
      source: 'hardcoded',
      intents: ['date_request'],
      cost_saved: 1,
      latency_ms: Date.now() - startTime
    };
  }

  // ── "Add Another" — add current treatment to basket, go back to categories ──
  if (msgLower === 'add_another' || (msgLower.includes('add') && msgLower.includes('another'))) {
    const selectedTreatment = currentState.data?.selectedTreatment;
    const existingSelected = currentState.data?.selectedTreatments || [];
    const updatedSelected = [...existingSelected];
    if (selectedTreatment && !updatedSelected.includes(selectedTreatment)) {
      updatedSelected.push(selectedTreatment);
    }
    setState(patientPhone, BOOKING_STATES.SELECTING_CATEGORY, {
      ...currentState.data,
      selectedTreatments: updatedSelected,
      selectedTreatment: undefined  // Clear so next selection is fresh
    });
    const selectedCount = updatedSelected.length;
    const suffix = selectedCount > 0 ? ` (you have ${selectedCount} in your basket)` : '';
    const catResponse = showCategorySelection(clinicConfig, startTime);
    catResponse.text = `${catResponse.text}${suffix}`;
    return catResponse;
  }

  // ── "Back to List" — return to treatment list or category selection ──
  if (msgLower === 'back_list' || (msgLower.includes('back') && msgLower.includes('list'))) {
    const category = currentState.data?.category;
    if (category) {
      const categoryServices = services.filter(s => getCategory(s) === category);
      if (categoryServices.length > 0) {
        setState(patientPhone, BOOKING_STATES.AWAITING_TREATMENT, currentState.data);
        const { getTreatmentsByCategoryMessage } = require('./whatsapp-interactive');
        return {
          text: `Here are our ${category} treatments:`,
          source: 'hardcoded',
          intents: ['category_selected'],
          cost_saved: 1,
          latency_ms: Date.now() - startTime,
          whatsappInteractive: getTreatmentsByCategoryMessage(category, categoryServices)
        };
      }
    }
    setState(patientPhone, BOOKING_STATES.SELECTING_CATEGORY, currentState.data);
    return showCategorySelection(clinicConfig, startTime);
  }

  // ── PRIORITY: Check if user tapped a category (works in ANY booking state) ──
  const catId = extractCategoryId(message, services);
  if (catId) {
    const categoryServices = services.filter(s => getCategory(s) === catId);
    if (categoryServices.length > 0) {
      setState(patientPhone, BOOKING_STATES.AWAITING_TREATMENT, {
        ...currentState.data,
        category: catId,
        categoryServices: categoryServices.map(s => s.name)
      });
      const { getTreatmentsByCategoryMessage } = require('./whatsapp-interactive');
      return {
        text: `Here are our ${catId} treatments:`,
        source: 'hardcoded',
        intents: ['category_selected'],
        cost_saved: 1,
        latency_ms: Date.now() - startTime,
        whatsappInteractive: getTreatmentsByCategoryMessage(catId, categoryServices)
      };
    }
  }
  
  // Edit button tapped on a (possibly stale) summary card while a booking
  // state is active — open the edit menu instead of falling into the state
  // machine. Works for in-progress bookings (no editBookingId → update at
  // confirm becomes a normal create) and post-booking edits alike.
  if (msgLower === 'i want to change something' || msgLower === 'confirm_change' || msgLower === 'edit') {
    setState(patientPhone, BOOKING_STATES.EDITING_BOOKING, currentState.data || {});
    const { getEditMenuButtons } = require('./whatsapp-interactive');
    return {
      text: 'No problem! What would you like to change?',
      source: 'hardcoded',
      intents: ['edit_booking'],
      cost_saved: 1,
      latency_ms: Date.now() - startTime,
      whatsappInteractive: getEditMenuButtons()
    };
  }

  // v2.4.4: "cancel MY APPOINTMENT/BOOKING" is NOT a booking-flow abort — it
  // is a real cancellation request against an existing booking. This guard's
  // substring match below used to swallow "I want to cancel my appointment"
  // typed mid-flow (UVT 2026-11-12: patient got "No problem!" and the cancel
  // vanished). Exit the stale flow and hand the message to the AI layer,
  // where the cancel functions live.
  const APPOINTMENT_CANCEL_RE = /(?:cancel|delete|remove)\s+(?:my\s+)?(?:appointment|booking|appt)\b|i\s+(?:want|need|would\s+like)\s+to\s+cancel|\bbatal\w*\b|\bpembatalan\b/i;
  if (APPOINTMENT_CANCEL_RE.test(message)) {
    resetIdle(patientPhone);
    return { text: null, source: 'openai', intents: ['cancel_request'], cost_saved: 0, latency_ms: Date.now() - startTime };
  }

  // Check if user wants to cancel the booking flow. Includes natural
  // refusals ("I don't want to book anything") not just the word "cancel".
  const cancelWords = ['cancel', 'never mind', 'nevermind', 'stop', 'forget it', 'go back',
    "don't want to book", "dont want to book", "do not want to book", "don't want this",
    "don't want anymore", "do not want this", 'not interested', 'changed my mind',
    'no thanks', 'no thank you', 'forget about it', 'not anymore', 'leave it'];

  // v2.5.42 (Ash UVT failure, 13 Dec): the +5/+15 edit-stall nudges fire
  // from ANY state inside an edit because editBookingId survives setState
  // merges (after tapping "Change Time" the patient sits in AWAITING_TIME,
  // not EDITING_BOOKING). Exits and keep-handling must therefore be
  // edit-aware everywhere, not just at the edit menu. Without this,
  // "KEEP" in AWAITING_TIME drew "Sorry, I didn't catch the time" (live
  // UVT failure) and a bare "no" mid-edit replied "I've stopped that
  // booking", wrongly implying the appointment itself was cancelled.
  const editExitOrig = currentState.data && currentState.data.editBookingId
    ? (currentState.data.editOriginal || {}) : null;
  const editExitText = (inviteCancel) => {
    const d = currentState.data || {};
    const svcE = editExitOrig.service || d.treatment || '';
    let whenE = '';
    try {
      const { formatBookingDateTime } = require('../utils/date-helpers');
      whenE = formatBookingDateTime(editExitOrig.date || d.date, editExitOrig.time || d.time) || '';
    } catch (e) { /* fall back to generic text */ }
    const what = svcE ? `Your ${svcE} appointment` : 'Your booking';
    const where = whenE ? ` on ${whenE}` : '';
    return inviteCancel
      ? `No change made. ${what}${where} stays exactly as booked 👍 If you meant to cancel that appointment, just reply CANCEL.`
      : `No problem! ${what}${where} stays exactly as booked 👍 If you change your mind later, just reply RESCHEDULE.`;
  };

  if (cancelWords.some(w => message.toLowerCase().includes(w))) {
    resetIdle(patientPhone);
    if (editExitOrig) {
      return { text: editExitText(true), source: 'hardcoded', intents: ['edit_abandoned'], cost_saved: 1, latency_ms: Date.now() - startTime };
    }
    return { text: "No problem! Let me know if you need anything else.", source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }

  // Bare denial mid-flow ("no", "nope", "nah") also exits, EXCEPT where
  // "no" carries specific meaning: AWAITING_CONFIRMATION (no goes to the
  // edit menu) and BOOKING_OFFERED (own denial handling). A denial
  // carrying new booking details ("no, not Friday, Saturday") keeps the
  // flow alive. v2.5.42: mid-edit denials use the slot-aware exit so the
  // patient hears their appointment is untouched.
  if (isDenial(message) && !fields.date && !fields.time &&
      currentState.state !== BOOKING_STATES.AWAITING_CONFIRMATION &&
      currentState.state !== BOOKING_STATES.BOOKING_OFFERED) {
    resetIdle(patientPhone);
    if (editExitOrig) {
      return { text: editExitText(false), source: 'hardcoded', intents: ['edit_abandoned'], cost_saved: 1, latency_ms: Date.now() - startTime };
    }
    return { text: "No problem, I've stopped that booking. If you'd like anything else, just say so.", source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }

  // v2.5.42 keep-guard: the +5/+15 edit-stall nudges invite KEEP from
  // whatever state the edit is parked in, so honor keep-words and the
  // post-+15 bare ack here, across all edit states EXCEPT
  // AWAITING_CONFIRMATION and BOOKING_OFFERED (there "yes" confirms the
  // edited booking and the existing no handling owns the semantics).
  // Guarded so a real edit instruction containing "keep" ("keep the date
  // but change the time") still falls through to the state handler.
  if (editExitOrig &&
      currentState.state !== BOOKING_STATES.AWAITING_CONFIRMATION &&
      currentState.state !== BOOKING_STATES.BOOKING_OFFERED) {
    const keepLower = message.toLowerCase();
    const keepWords = /\bkeep\b|\bas it is\b|\bunchanged\b|\bno changes?\b/.test(keepLower)
      && !/\bbut\b|\bchange (the|my|to)\b|\bmove\b|\bshift\b|\bswap\b/.test(keepLower);
    const bareAckEdit = /^(yes|yeah|yep|ya|ok|okay|sure|alright|fine|noted|👍|👌|👍🏻)[.!\s]*$/i.test(message.trim());
    if (keepWords || (bareAckEdit && (currentState.followUpStage || 0) === 2)) {
      resetIdle(patientPhone);
      return { text: editExitText(false), source: 'hardcoded', intents: ['edit_abandoned'], cost_saved: 1, latency_ms: Date.now() - startTime };
    }
  }

  // ── OFF-TOPIC ESCAPE: patient changed the subject mid-flow ───────────
  // A stale booking state must NEVER trap unrelated messages. If the patient
  // asks about treatments, prices, hours, etc. while a booking state is active,
  // exit the booking flow and answer their actual question.
  // (Date/time answers and bare treatment names still continue the booking —
  //  only messages with a clear NON-booking intent escape.)
  // v2.5.32 (C4): a mid-flow QUESTION escapes even when a date word parses —
  // "Adakah anda buka pada hari Rabu? … senarai harga?" is a QUESTION to be
  // answered, not a date change. The old gate needed an English intent match,
  // so Malay/zh/ta questions fell through to "Sorry, I didn't catch the time."
  // Guards: a parsed TIME means a booking answer ("how about 2pm?"); a bare
  // "Saturday?" (qmark, no question word) is a date proposal, not an escape;
  // "how about …" is a suggestion, not a question.
  const MIDFLOW_QWORD_RE = /吗|么|adakah|berapakah?|bolehkah|\bharga\b|\bsenarai\b|什么|多少|价格|என்ன|எவ்வளவு|\b(?:what|which|why|when|where|price|pricing|cost|how\s+much|how\s+long|list)\b/i;
  const midFlowQuestion = (!fields.time && /\?|？/.test(message) && MIDFLOW_QWORD_RE.test(message) && !/how\s+about/i.test(message))
    ? { intent: 'offtopic_question' } : null;
  if (midFlowQuestion || (!fields.date && !fields.time)) {
    const isBareServiceName = services.some(s => msgLower === s.name.toLowerCase());
    // NEW: In AWAITING_TREATMENT, any message containing a service name is likely
    // the user providing their treatment choice — don't treat as off-topic inquiry.
    // Unified matcher (v2.2.2): same prefix-aware matching as compare answers
    // and treatment selection — one matching rule everywhere.
    const isTreatmentSelection = currentState.state === BOOKING_STATES.AWAITING_TREATMENT && 
      findMentionedServices(message, services).length > 0;
    // Comparison / what-is questions ("what's the difference between X and
    // Y", "what is dry needling") match no intent in the matcher — catch the
    // phrasing directly. Hoisted ABOVE the selection guard (v2.2.1): a
    // mid-flow QUESTION that names treatments is still a question — without
    // this, "what's the difference between dry needling and spinal
    // decompression" gets swallowed as a treatment selection.
    const COMPARE_OR_INFO_RE = /\bdifferences?\s+between\b|\bcompar(?:e|ing|ison)\b|\bversus\b|\bvs\.?\s|\bwhich\s+(?:one|treatment|service)\b[^?]*(?:better|best|differ)|^(?:what|what's|whats)\s+(?:is|are)\s|^how\s+does\s+\w+\s+work/i;
    const compareInfoMatch = COMPARE_OR_INFO_RE.test(message) ? { intent: 'offtopic_question' } : null;
    
    if (!isBareServiceName && (!isTreatmentSelection || compareInfoMatch)) {
      const { matchIntents } = require('./intent-matcher');
      const OFF_TOPIC_INTENTS = [
        'service_list', 'treatment_enquiry', 'pricing_general', 'pricing_specific',
        'pricing_inquiry', 'operating_hours', 'location', 'location_inquiry',
        'faq', 'faq_prep', 'faq_aftercare', 'greeting', 'goodbye',
        'check_appointment', 'human_handoff', 'language_switch', 'clarification'
      ];
      const offTopicMatch = (matchIntents(message, conversationHistory, false) || [])
        .find(m => m.confidence >= 0.7 && OFF_TOPIC_INTENTS.includes(m.intent));
      // service_inquiry escapes ONLY with an explicit question phrase
      // ("know more about X", "do you offer X") — never for bare names
      const inquiryMatch = !offTopicMatch && (matchIntents(message, conversationHistory, false) || [])
        .find(m => m.intent === 'service_inquiry' && m.confidence >= 0.85 && m.params?.treatment && msgLower !== m.params.treatment);
      // (compareInfoMatch is hoisted above the selection guard — v2.2.1)
      // Symptom statements ("I have back pain", "my neck is stiff") deserve an
      // answered recommendation from the info expert (it holds the menu) —
      // not the category-list fallback. Word boundaries keep "painful" etc.
      // from false-firing; date/time/selection guards above still apply.
      const SYMPTOM_RE = /\b(pain|ache|aching|hurts?|hurting|sore(?:ness)?|stiff(?:ness)?|numb(?:ness)?|tingl(?:e|es|ing)|cramp(?:s|ing)?|spasms?|strain(?:ed)?|sprain(?:ed)?|injur(?:y|ies|ed)|sciatica|migraines?|headaches?|discomfort)\b/i;
      const symptomMatch = SYMPTOM_RE.test(message) ? { intent: 'offtopic_question' } : null;
      const escapeIntent = midFlowQuestion || offTopicMatch || inquiryMatch || compareInfoMatch || symptomMatch;
      // Waitlist request mid-booking (v2.3.3, Feedback: "replied yes to the
      // waitlist but conversation seems to break"). Handle DETERMINISTICALLY
      // with the booking context we already hold: insert the row now (the old
      // LLM path said "I'll add you!" but re-asked for date/treatment and
      // never inserted), then offer to resume the parked booking — so a "yes"
      // reply unambiguously continues the booking. Checked BEFORE the generic
      // off-topic escape: waitlist phrasing double-fires service_inquiry at
      // 0.85, which used to steal the message into the LLM + resume-prompt
      // collision this fix exists to kill.
      const waitlistMatch = (matchIntents(message, conversationHistory, false) || [])
        .find(m => m.intent === 'waitlist_request' && m.confidence >= 0.7);
      if (waitlistMatch) {
        const suspended = { state: currentState.state, data: { ...(currentState.data || {}) } };
        const d = suspended.data;
        const svcNames = (Array.isArray(d.treatments) && d.treatments.length ? d.treatments : (d.treatment ? [d.treatment] : [])).join(' + ');
        let wlText;
        if (!waitlistEnabledFor(clinicConfig)) {
          wlText = `Our waitlist isn't open right now, let's find you a slot instead.`;
        } else {
          try {
            const { supabase } = require('../supabase/client');
            const { formatDateStrDisplay } = require('../utils/date-helpers');
            const { data: existing } = await supabase.from('waitlist').select('id, preferred_date')
              .eq('client_id', clinicConfig.id).eq('customer_phone', patientPhone).eq('status', 'active');
            const dupe = (existing || []).find(e => (e.preferred_date || null) === (d.date || null));
            if (!dupe) {
              const { error: wlErr } = await supabase.from('waitlist').insert({
                client_id: clinicConfig.id,
                customer_name: d.name || null,
                customer_phone: patientPhone,
                preferred_service: svcNames || null,
                preferred_date: d.date || null,
                preferred_time_range: d.time || 'any',
                status: 'active'
              });
              if (wlErr) throw new Error(wlErr.message);
            }
            const bits = [];
            if (d.date) bits.push(formatDateStrDisplay(d.date));
            if (d.time) bits.push(`around ${d.time}`);
            if (svcNames) bits.push(svcNames);
            const forWhat = bits.length ? ` for ${bits.join(' · ')}` : '';
            wlText = dupe
              ? `You're already on our waitlist${forWhat}, I'll WhatsApp you the moment a slot opens. 🙌`
              : `Done, you're on our waitlist${forWhat}. I'll WhatsApp you the moment a slot opens. 🙌`;
          } catch (wlEx) {
            console.error(`[BOOKING_FLOW] Waitlist insert failed: ${wlEx.message}`);
            wlText = `I couldn't add you to the waitlist just now, please try again in a moment.`;
          }
        }
        resetIdle(patientPhone);
        setState(patientPhone, BOOKING_STATES.AWAITING_RESUME, { suspended });
        return {
          text: wlText + buildResumeOffer(suspended),
          source: 'hardcoded',
          cost_saved: 1,
          latency_ms: Date.now() - startTime
        };
      }
      if (escapeIntent) {
        console.log(`[BOOKING_FLOW] Off-topic '${escapeIntent.intent}' in state ${currentState.state}, suspending booking, answering, will offer resume`);
        // SUSPEND, don't destroy: answer the question, then offer to pick the
        // booking up exactly where the patient left off (Ash, v2.1.8).
        // Order matters: resetIdle BEFORE the recursive routeMessage call so
        // the re-entry sees IDLE; only then park the snapshot in AWAITING_RESUME.
        const suspended = { state: currentState.state, data: { ...(currentState.data || {}) } };
        resetIdle(patientPhone);
        // Compare/what-is questions naming services from THIS clinic's menu
        // get a deterministic menu-data answer — no LLM, so the medical
        // red-line sanitizer cannot misfire on a factual comparison (v2.2.1).
        const mentionedServices = compareInfoMatch ? findMentionedServices(message, services) : [];
        let aiResult;
        if (compareInfoMatch && mentionedServices.length > 0) {
          aiResult = {
            text: buildCompareAnswer(mentionedServices),
            source: 'hardcoded',
            cost_saved: 1,
            latency_ms: Date.now() - startTime
          };
        } else {
          aiResult = await routeMessage(message, clinicConfig, patientPhone, conversationHistory);
        }
        setState(patientPhone, BOOKING_STATES.AWAITING_RESUME, { suspended });
        const resumeLine = buildResumeOffer(suspended);
        if (aiResult && typeof aiResult === 'object') {
          if (aiResult.text) aiResult.text += resumeLine;
          else aiResult.resumePrompt = resumeLine; // AI-generated reply — bot-engine appends it
        }
        return aiResult;
      }
    }
  }

  switch (currentState.state) {
    case BOOKING_STATES.BOOKING_OFFERED:
      // Bot offered to help with booking ("Would you like me to assist with booking?")
      // Patient replied — check if Yes or No
      if (isConfirmation(message)) {
        // Patient confirmed — start booking flow, preserve any data from offer
        const offerData = currentState.data || {};
        if (offerData.date && offerData.time && offerData.treatment) {
          // All fields already collected — show confirmation summary before booking
          setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, offerData);
          return await buildConfirmationResponse(clinicConfig, patientPhone, offerData.date, offerData.time, offerData.treatments || [offerData.treatment], startTime);
        }
        if (offerData.date) {
          const offerTreatments = offerData.treatments || (offerData.treatment ? [offerData.treatment] : []);
          setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { date: offerData.date, treatment: offerData.treatment, treatments: offerTreatments });
          // Show time slot buttons (same template as the rest of the booking flow)
          try {
            const { getAvailableSlots } = require('./availability-engine');
            const avail = await getAvailableSlots(clinicConfig.id, offerData.date, offerTreatments, clinicConfig);
            if (avail.available && avail.slots.length > 0) {
              const { getTimeSlotButtons } = require('./whatsapp-interactive');
              const bodyTxt = `Great! Here are available times on ${offerData.date}:${windowsLineFor(avail.slots, offerTreatments, clinicConfig.config?.services || clinicConfig.services) || `\n🕐 ${avail.operatingHours}`}`;
              return {
                text: bodyTxt,
                source: 'hardcoded',
                cost_saved: 1,
                latency_ms: Date.now() - startTime,
                whatsappInteractive: getTimeSlotButtons(avail.slots, avail.operatingHours, bodyTxt, offerData.date)
              };
            }
          } catch (e) {
            console.error(`[BOOKING_OFFERED] getAvailableSlots error: ${e.message}`);
          }
          return { text: `Great! ${offerData.date} noted. What time works for you?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
        }
        // Treatment known (or nothing known) — show date buttons either way
        const offerTreatments = offerData.treatments || (offerData.treatment ? [offerData.treatment] : []);
        setState(patientPhone, BOOKING_STATES.AWAITING_DATE, offerData.treatment ? { treatment: offerData.treatment, treatments: offerTreatments } : {});
        try {
          const { getNextAvailableDates } = require('./availability-engine');
          const { getDateButtonOptions } = require('./whatsapp-interactive');
          const dateOptions = await getNextAvailableDates(clinicConfig.id, offerTreatments, clinicConfig, 3);
          if (dateOptions.length > 0) {
            return {
              text: offerData.treatment
                ? `Perfect! When would you like your ${offerData.treatment}?`
                : 'Excellent! When would you like to come in?',
              source: 'hardcoded',
              cost_saved: 1,
              latency_ms: Date.now() - startTime,
              whatsappInteractive: getDateButtonOptions(dateOptions)
            };
          }
        } catch (e) {
          console.error(`[BOOKING_OFFERED] getNextAvailableDates error: ${e.message}`);
        }
        return { text: offerData.treatment
          ? `Perfect! What date works for your ${offerData.treatment} appointment? (e.g., 'next Tuesday' or 'July 15')`
          : `Excellent! What date works for you? (e.g., 'next Tuesday' or 'July 15')`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      } else if (isDenial(message)) {
        resetIdle(patientPhone);
        return { text: `No problem! Feel free to ask about our treatments, pricing, or anything else.`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      } else {
        // Patient said something else (not Yes/No) — treat as booking intent with data
        resetIdle(patientPhone);
        return await startBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime);
      }
    
    case BOOKING_STATES.AWAITING_DATE:
      if (!data.date) {
        return { text: "Sorry, I didn't catch the date. Could you say it again? (e.g., 'next Tuesday' or 'May 27')", source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      }
      // ─── VALIDATE: Reject past dates ──────────────────────────────
      const { isDateInPast } = require('../utils/date-helpers');
      if (isDateInPast(data.date)) {
        const todaySG = new Date().toLocaleDateString('en-SG', { timeZone: 'Asia/Singapore', weekday: 'long', day: 'numeric', month: 'short' });
        return {
          text: `I'm sorry, I'm not able to book for ${data.date} as that date has already passed. Today is ${todaySG}. Please choose a future date.`,
          source: 'hardcoded',
          cost_saved: 1,
          latency_ms: Date.now() - startTime
        };
      }
      if (data.time) {
        // Validate time against opening hours — duration-aware (v2.3.2): the
        // session must END before closing, not just start before it.
        const durTx1 = currentState.data?.treatments || (currentState.data?.treatment ? [currentState.data.treatment] : []);
        const v = validateBookingTime(data.date, data.time, hours, totalDurationFor(durTx1, clinicConfig.config?.services || clinicConfig.services));
        if (!v.isOpen) {
          // Time is invalid — find next available times on the same date, or next available dates
          const { findNextSlotsOnDate, findNextAvailableAfter } = require('./availability-engine');
          const existingTreatment = currentState.data?.treatment || currentState.data?.treatments?.[0];
          const existingTreatments = currentState.data?.treatments || (existingTreatment ? [existingTreatment] : []);
          
          // Show ALL available slots on the SAME date — keep the patient on
          // the day they chose instead of bouncing them back to date selection
          const { getAvailableSlots: _getSlots } = require('./availability-engine');
          const sameDay = await _getSlots(clinicConfig.id, data.date, existingTreatments, clinicConfig);
          if (sameDay.available && sameDay.slots.length > 0) {
            setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { date: data.date, treatment: existingTreatment, treatments: existingTreatments });
            const { getTimeSlotButtons } = require('./whatsapp-interactive');
            const reasonText = slotRejectReason(data.date, data.time, v) || `Sorry, we're not open at ${data.time} on that day.`;
            const bodyText = `${reasonText} Here are times that work:${windowsLineFor(sameDay.slots, existingTreatments, clinicConfig.config?.services || clinicConfig.services)}`;
            return {
              text: bodyText,
              source: 'hardcoded',
              cost_saved: 1,
              latency_ms: Date.now() - startTime,
              whatsappInteractive: getTimeSlotButtons(sameDay.slots, sameDay.operatingHours, bodyText, data.date)
            };
          }
          
          // No slots on this date — auto-suggest next available dates
          const nextAvail = await findNextAvailableAfter(clinicConfig.id, existingTreatments, clinicConfig, data.date);
          if (nextAvail.found) {
            setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { treatment: existingTreatment, treatments: existingTreatments });
            const { getDateButtonOptions } = require('./whatsapp-interactive');
            const { formatDateStrDisplay } = require('../utils/date-helpers');
            const bodyText = `${slotRejectReason(data.date, data.time, v) || `${formatDateStrDisplay(data.date)} is fully booked.`} Here are the next available dates:${waitlistHintFor(clinicConfig)}`;
            return {
              text: bodyText,
              source: 'hardcoded',
              cost_saved: 1,
              latency_ms: Date.now() - startTime,
              whatsappInteractive: getDateButtonOptions(nextAvail.allDates, bodyText)
            };
          }
          
          return { text: `Sorry, we're not open at ${data.time} on that day. ${v.reason}. What time between ${v.openTime}–${v.closeTime} works for you?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
        }
        // CRITICAL: If treatment is ALREADY known from previous turn, skip AWAITING_TREATMENT
        const existingTreatment = currentState.data?.treatment || currentState.data?.treatments?.[0];
        const existingTreatments = currentState.data?.treatments || (existingTreatment ? [existingTreatment] : []);
        if (existingTreatment) {
          // Show confirmation summary instead of booking directly
          setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, { 
            date: data.date, 
            time: data.time, 
            treatment: existingTreatment, 
            treatments: existingTreatments 
          });
          return await buildConfirmationResponse(clinicConfig, patientPhone, data.date, data.time, existingTreatments, startTime);
        }
        // v2.4.0: treatment unknown, but the slot itself must be validated
        // BEFORE we tell the patient it "works" — a holiday/blocked slot used
        // to sail through here unchallenged.
        try {
          const { validateBookingSlot } = require('./availability-engine');
          // v2.5.43: exclude the booking being edited, its own slot must not block it
          const gate = await validateBookingSlot(clinicConfig.id, data.date, data.time, clinicConfig.config?.appointment_duration_minutes || 60, clinicConfig, currentState.data?.editBookingId || undefined);
          if (!gate.ok) {
            console.log(`[AWAITING_DATE] slot gate BLOCKED, ${data.date} ${data.time}: ${gate.reason}`);
            return await slotRefusalResponse(clinicConfig, patientPhone, data.date, data.time, existingTreatments, gate, startTime);
          }
        } catch (gateErr) {
          console.error('[AWAITING_DATE] slot gate failed (fail-open):', gateErr.message);
          try {
            const { notifyAdmin } = require('../monitoring/audit-system');
            await notifyAdmin(`⚠️ Booking gate ERROR (fail-open), date-state slot check threw for clinic ${clinicConfig.id} on ${data.date} ${data.time}: ${gateErr.message}`);
          } catch { /* alerting must never break booking */ }
        }
        setState(patientPhone, BOOKING_STATES.AWAITING_TREATMENT, { date: data.date, time: data.time });
        return { text: `${data.date} at ${data.time} works! Which treatment would you like?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      }
      
      // Date selected but no time yet — show available time slots
      const existingTreatment = currentState.data?.treatment || currentState.data?.treatments?.[0];
      const existingTreatments = currentState.data?.treatments || (existingTreatment ? [existingTreatment] : []);
      
      if (existingTreatment) {
        const { getAvailableSlots, findNextAvailableAfter } = require('./availability-engine');
        const avail = await getAvailableSlots(clinicConfig.id, data.date, existingTreatments, clinicConfig);
        const { formatDateStrDisplay } = require('../utils/date-helpers');
        
        if (avail.available && avail.slots.length > 0) {
          setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { date: data.date, treatment: existingTreatment, treatments: existingTreatments });
          const { getTimeSlotButtons } = require('./whatsapp-interactive');
          const bodyText = `Here are available times on ${formatDateStrDisplay(data.date)}:${windowsLineFor(avail.slots, existingTreatments, clinicConfig.config?.services || clinicConfig.services) || `\n🕐 ${avail.operatingHours}`}`;
          return {
            text: bodyText,
            source: 'hardcoded',
            cost_saved: 1,
            latency_ms: Date.now() - startTime,
            whatsappInteractive: getTimeSlotButtons(avail.slots, avail.operatingHours, bodyText, data.date)
          };
        }
        
        // Date has no slots — auto-suggest next available dates
        // Distinguish "closed that day" from "fully booked" so the patient knows WHY
        const isClosedDay = avail.reason && /closed/i.test(avail.reason);
        const nextAvail = await findNextAvailableAfter(clinicConfig.id, existingTreatments, clinicConfig, data.date);
        if (nextAvail.found) {
          const { getDateButtonOptions } = require('./whatsapp-interactive');
          const bodyText = isClosedDay
            ? `Sorry, ${avail.reason}. Here are the next available dates:`
            : `${formatDateStrDisplay(data.date)} is fully booked. Here are the next available dates:${waitlistHintFor(clinicConfig)}`;
          return {
            text: bodyText,
            source: 'hardcoded',
            cost_saved: 1,
            latency_ms: Date.now() - startTime,
            whatsappInteractive: getDateButtonOptions(nextAvail.allDates, bodyText)
          };
        }
        
        return { text: isClosedDay ? `Sorry, ${avail.reason}.` : `${formatDateStrDisplay(data.date)} is fully booked. Please try another date.${waitlistHintFor(clinicConfig)}`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      }
      
      // v2.4.0: no treatment chosen yet — still refuse a fully-out day
      // (closed / holiday / blocked / capped) instead of "{date} works".
      setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { date: data.date });
      try {
        const { getAvailableSlots: _getSlotsDay } = require('./availability-engine');
        const dayAvail = await _getSlotsDay(clinicConfig.id, data.date, existingTreatments, clinicConfig);
        if (!dayAvail.available || dayAvail.slots.length === 0) {
          console.log(`[AWAITING_DATE] day gate BLOCKED, ${data.date}: ${dayAvail.reason || 'no slots'}`);
          return await slotRefusalResponse(clinicConfig, patientPhone, data.date, null, existingTreatments,
            { reason: dayAvail.reason || `${data.date} is fully booked` }, startTime);
        }
      } catch (dayErr) {
        console.error(`[AWAITING_DATE] day-level availability check error (fail-open): ${dayErr.message}`);
        try {
          const { notifyAdmin } = require('../monitoring/audit-system');
          await notifyAdmin(`⚠️ Booking gate ERROR (fail-open), day-level check threw for clinic ${clinicConfig.id} on ${data.date}: ${dayErr.message}`);
        } catch { /* alerting must never break booking */ }
      }
      return { text: `${data.date} works. What time would you prefer?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
    
    case BOOKING_STATES.AWAITING_TIME:
      // v2.5.30 (stale-tap supersede): a bare re-statement of the CURRENT date
      // — e.g. a superseded stale time-button tap (bot-engine re-anchors those
      // to the flow date), or the patient simply typing the same day again —
      // refreshes that day's slot list instead of the unhelpful "didn't catch
      // the time" re-ask. The fresh list's buttons carry fresh dated IDs.
      if (!data.time && fields.date && fields.date === currentState.data?.date) {
        try {
          const { getAvailableSlots: _getSlotsRefresh } = require('./availability-engine');
          const refreshTx = currentState.data?.treatments || (currentState.data?.treatment ? [currentState.data.treatment] : []);
          const refreshAvail = await _getSlotsRefresh(clinicConfig.id, fields.date, refreshTx, clinicConfig);
          if (refreshAvail.available && refreshAvail.slots.length > 0) {
            const { getTimeSlotButtons: _refreshBtns } = require('./whatsapp-interactive');
            const { formatDateStrDisplay: _fmtRefresh } = require('../utils/date-helpers');
            const refreshBody = `Here are the current available times on ${_fmtRefresh(fields.date)}:${windowsLineFor(refreshAvail.slots, refreshTx, clinicConfig.config?.services || clinicConfig.services) || `\n🕐 ${refreshAvail.operatingHours}`}`;
            return {
              text: refreshBody,
              source: 'hardcoded',
              intents: ['time_suggestion'],
              cost_saved: 1,
              latency_ms: Date.now() - startTime,
              whatsappInteractive: _refreshBtns(refreshAvail.slots, refreshAvail.operatingHours, refreshBody, fields.date)
            };
          }
          // The day filled up since the list was sent — honest refusal.
          console.log(`[AWAITING_TIME] same-date refresh found no slots, ${fields.date}: ${refreshAvail.reason || 'none'}`);
          return await slotRefusalResponse(clinicConfig, patientPhone, fields.date, null, refreshTx,
            { reason: refreshAvail.reason || `${fields.date} is fully booked` }, startTime);
        } catch (rfErr) {
          console.error(`[AWAITING_TIME] same-date refresh error (falling through to re-ask): ${rfErr.message}`);
        }
      }
      // v2.5.10 (R-2): a mid-flow DATE change ("actually, Wednesday 18 November")
      // must REPLACE the stored date — the old early-return dropped fresh fields
      // and the next "11am" silently booked the stale day. Persist first, then
      // branch: new date → acknowledge + re-gate the day; anything else with no
      // time → keep the re-ask, but only after saving any new treatment info.
      if (!data.time && fields.date && fields.date !== currentState.data?.date) {
        setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { ...currentState.data, ...fields });
        const mergedTx = (fields.treatments && fields.treatments.length ? fields.treatments
          : (fields.treatment ? [fields.treatment]
          : (currentState.data?.treatments || (currentState.data?.treatment ? [currentState.data.treatment] : []))));
        const { formatDateStrDisplay: fmtDateChange } = require('../utils/date-helpers');
        try {
          const { getAvailableSlots: _getSlotsNewDay } = require('./availability-engine');
          const newDayAvail = await _getSlotsNewDay(clinicConfig.id, fields.date, mergedTx, clinicConfig);
          if (!newDayAvail.available || newDayAvail.slots.length === 0) {
            console.log(`[AWAITING_TIME] date-change day gate BLOCKED, ${fields.date}: ${newDayAvail.reason || 'no slots'}`);
            return await slotRefusalResponse(clinicConfig, patientPhone, fields.date, null, mergedTx,
              { reason: newDayAvail.reason || `${fields.date} is fully booked` }, startTime);
          }
        } catch (dcErr) {
          console.error(`[AWAITING_TIME] date-change day check error (fail-open): ${dcErr.message}`);
          try {
            const { notifyAdmin } = require('../monitoring/audit-system');
            await notifyAdmin(`⚠️ Booking gate ERROR (fail-open), date-change check threw for clinic ${clinicConfig.id} on ${fields.date}: ${dcErr.message}`);
          } catch { /* alerting must never break booking */ }
        }
        return { text: `Got it, ${fmtDateChange(fields.date)}. What time would you prefer?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      }
      if (!data.time) {
        // Persist any freshly-stated treatment so nothing the patient says is dropped
        const freshBits = {};
        if (fields.treatments && fields.treatments.length) { freshBits.treatments = fields.treatments; freshBits.treatment = fields.treatments[0]; }
        else if (fields.treatment) { freshBits.treatment = fields.treatment; freshBits.treatments = [fields.treatment]; }
        if (Object.keys(freshBits).length > 0) setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { ...currentState.data, ...freshBits });
        return { text: "Sorry, I didn't catch the time. Could you say it again? (e.g., '2pm' or 'morning')", source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      }
      
      // Validate date exists — if not, ask for it first
      const date = data.date || currentState.data?.date;
      if (!date) {
        setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { time: data.time });
        return { text: `Got it, ${data.time}. What date would you like?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      }
      
      // Validate time against opening hours — duration-aware (v2.3.2): the
      // session must END before closing, not just start before it.
      const durTx2 = currentState.data?.treatments || (currentState.data?.treatment ? [currentState.data.treatment] : []);
      const v = validateBookingTime(date, data.time, hours, totalDurationFor(durTx2, clinicConfig.config?.services || clinicConfig.services));
      if (!v.isOpen) {
        // Time outside hours — find next available slots on same date, or next dates
        const existingTreatment2 = currentState.data?.treatment || currentState.data?.treatments?.[0];
        const existingTreatments2 = currentState.data?.treatments || (existingTreatment2 ? [existingTreatment2] : []);
        
        try {
          const { getAvailableSlots, findNextAvailableAfter } = require('./availability-engine');

          // Show ALL available slots on the SAME date — the patient already chose
          // this day, so keep them on it. (Requested time may be after closing,
          // so "later slots after 8pm" would find nothing and wrongly bounce
          // the patient back to date selection.)
          const sameDay = await getAvailableSlots(clinicConfig.id, date, existingTreatments2, clinicConfig, currentState.data?.editBookingId || undefined);
          if (sameDay.available && sameDay.slots.length > 0) {
            setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { date, treatment: existingTreatment2, treatments: existingTreatments2 });
            const { getTimeSlotButtons } = require('./whatsapp-interactive');
            const reasonText = slotRejectReason(date, data.time, v) || `Sorry, we're not open at ${data.time} on that day.`;
            const bodyText = `${reasonText} Here are times that work:${windowsLineFor(sameDay.slots, existingTreatments2, clinicConfig.config?.services || clinicConfig.services)}`;
            return {
              text: bodyText,
              source: 'hardcoded',
              intents: ['time_suggestion'],
              cost_saved: 1,
              latency_ms: Date.now() - startTime,
              whatsappInteractive: getTimeSlotButtons(sameDay.slots, sameDay.operatingHours, bodyText, date)
            };
          }

          // No slots at all on this date — suggest next available dates
          const nextAvail = await findNextAvailableAfter(clinicConfig.id, existingTreatments2, clinicConfig, date);
          if (nextAvail.found) {
            setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { treatment: existingTreatment2, treatments: existingTreatments2 });
            const { getDateButtonOptions } = require('./whatsapp-interactive');
            const { formatDateStrDisplay } = require('../utils/date-helpers');
            const bodyText = `${slotRejectReason(date, data.time, v) || `${formatDateStrDisplay(date)} is fully booked.`} Here are the next available dates:${waitlistHintFor(clinicConfig)}`;
            return {
              text: bodyText,
              source: 'hardcoded',
              intents: ['date_suggestion'],
              cost_saved: 1,
              latency_ms: Date.now() - startTime,
              whatsappInteractive: getDateButtonOptions(nextAvail.allDates, bodyText)
            };
          }
        } catch (err) {
          console.error(`[AWAITING_TIME] Availability check error: ${err.message}`);
        }
        
        return { text: `Sorry, we're not open at ${data.time} on that day. ${v.reason}. What time between ${v.openTime}–${v.closeTime} works for you?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      }
      
      // Time is valid — check if it's actually available (not already booked)
      const existingTreatment2 = currentState.data?.treatment || currentState.data?.treatments?.[0];
      const existingTreatments2 = currentState.data?.treatments || (existingTreatment2 ? [existingTreatment2] : []);
      
      try {
        const { getAvailableSlots, findNextAvailableAfter, validateBookingSlot } = require('./availability-engine');
        const availCheck = await getAvailableSlots(clinicConfig.id, date, existingTreatments2, clinicConfig, currentState.data?.editBookingId || undefined);

        // DEFENSIVE: if slot engine says no slots available at all, block the booking
        if (!availCheck || !availCheck.available) {
          // No slots at all on this day — suggest next dates
          const nextAvail = await findNextAvailableAfter(clinicConfig.id, existingTreatments2, clinicConfig, date);
          if (nextAvail.found) {
            setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { treatment: existingTreatment2, treatments: existingTreatments2 });
            const { getDateButtonOptions } = require('./whatsapp-interactive');
            const { formatDateStrDisplay } = require('../utils/date-helpers');
            const closedDay = availCheck?.reason && /closed/i.test(availCheck.reason);
            const bodyText = closedDay
              ? `Sorry, ${availCheck.reason}. Here are the next available dates:`
              : `${formatDateStrDisplay(date)} is fully booked. Here are the next available dates:${waitlistHintFor(clinicConfig)}`;
            return {
              text: bodyText,
              source: 'hardcoded',
              intents: ['date_suggestion'],
              cost_saved: 1,
              latency_ms: Date.now() - startTime,
              whatsappInteractive: getDateButtonOptions(nextAvail.allDates, bodyText)
            };
          }
          return {
            text: `Sorry, ${date} is fully booked. Please choose a different date.${waitlistHintFor(clinicConfig)}`,
            source: 'hardcoded',
            cost_saved: 1,
            latency_ms: Date.now() - startTime
          };
        }

        // v2.4.1 [BOTH]: typed time goes through the FULL gate (DB overlaps +
        // Google Calendar blocks + holidays + operating hours) — the same
        // standard as the confirm card. The old DB-only isTimeAvailable let a
        // calendar-blocked time (e.g. "12.30pm?" during a 12–1pm clinic block)
        // sail through to category selection and only refused at the card.
        // Refuse HERE instead, with same-day alternatives, via the shared
        // v2.4.0 refusal builder (keeps AWAITING_TIME state + date intact).
        const gateDur = totalDurationFor(existingTreatments2, clinicConfig.config?.services || [])
          || clinicConfig.config?.appointment_duration_minutes || 60;
        // v2.5.43: exclude the booking being edited, its own slot must not block it
        const gate = await validateBookingSlot(clinicConfig.id, date, data.time, gateDur, clinicConfig, currentState.data?.editBookingId || undefined);
        if (!gate.ok) {
          console.log(`[AWAITING_TIME] slot gate BLOCKED ${date} ${data.time}: ${gate.reason || 'unavailable'}`);
          const refusal = await slotRefusalResponse(clinicConfig, patientPhone, date, data.time, existingTreatments2, gate, startTime);
          // Preserve the waitlist out patients have had since v2.3.3 —
          // slotRefusalResponse is shared and stays generic.
          if (refusal.text && clinicConfig.config?.booking_waitlist_enabled) refusal.text += waitlistHintFor(clinicConfig);
          return refusal;
        }
      } catch (err) {
        console.error(`[AWAITING_TIME] Slot availability check error: ${err.message}`);
        return {
          text: `I'm having trouble checking availability right now. Please try again in a moment.`,
          source: 'hardcoded',
          cost_saved: 1,
          latency_ms: Date.now() - startTime
        };
      }
      
      // Time is valid — proceed to confirmation (show summary before booking)
      // existingTreatment2 and existingTreatments2 already declared above
      if (existingTreatment2) {
        // Show confirmation summary before creating the booking
        setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, { 
          date, 
          time: data.time, 
          treatment: existingTreatment2, 
          treatments: existingTreatments2 
        });
        return await buildConfirmationResponse(clinicConfig, patientPhone, date, data.time, existingTreatments2, startTime);
      }
      if (data.treatment) {
        const treatments = [data.treatment];
        setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, { date, time: data.time, treatment: data.treatment, treatments });
        return await buildConfirmationResponse(clinicConfig, patientPhone, date, data.time, treatments, startTime);
      }
      // Treatment not known — show category selection
      setState(patientPhone, BOOKING_STATES.SELECTING_CATEGORY, { date, time: data.time });
      return showCategorySelection(clinicConfig, startTime);
    
    case BOOKING_STATES.SELECTING_CATEGORY:
      // User selected a category from the list
      if (catId) {
        const categoryServices = services.filter(s => getCategory(s) === catId);
        if (categoryServices.length > 0) {
          setState(patientPhone, BOOKING_STATES.AWAITING_TREATMENT, { 
            ...currentState.data, 
            category: catId,
            categoryServices: categoryServices.map(s => s.name)
          });
          const { getTreatmentsByCategoryMessage } = require('./whatsapp-interactive');
          return {
            text: `Here are our ${catId} treatments:`,
            source: 'hardcoded',
            intents: ['category_selected'],
            cost_saved: 1,
            latency_ms: Date.now() - startTime,
            whatsappInteractive: getTreatmentsByCategoryMessage(catId, categoryServices)
          };
        }
      }
      // If no category matched, show category list again
      return showCategorySelection(clinicConfig, startTime);
    
    case BOOKING_STATES.AWAITING_TREATMENT:
      // Check if user tapped/typed a specific treatment name
      // (services and msgLower already declared at top of handleBookingFlow)
      
      // Find ALL matching treatments from message (supports multi-treatment bookings)
      // Unified matcher (v2.2.2): "spinal decompression" now selects
      // "Spinal Decompression Therapy" — same rule as compare answers.
      let matchedServices = findMentionedServices(message, services);
      
      // Also check categoryServices from state (treatments in current category)
      if (matchedServices.length === 0 && currentState.data?.categoryServices) {
        for (const tName of currentState.data.categoryServices) {
          if (msgLower.includes(tName.toLowerCase())) {
            const matched = services.find(s => s.name.toLowerCase() === tName.toLowerCase());
            if (matched) matchedServices.push(matched);
          }
        }
      }
      
      if (matchedServices.length > 0) {
        const selectedTreatments = currentState.data?.selectedTreatments || [];
        const allSelected = [...selectedTreatments];
        
        for (const svc of matchedServices) {
          if (!allSelected.includes(svc.name)) {
            allSelected.push(svc.name);
          }
        }
        
        setState(patientPhone, BOOKING_STATES.TREATMENT_INFO, {
          ...currentState.data,
          selectedTreatment: matchedServices[0].name,
          selectedTreatments: allSelected
        });
        
        // Single treatment selected — show detailed info card
        if (matchedServices.length === 1 && allSelected.length === 1) {
          const { getTreatmentInfoCard } = require('./whatsapp-interactive');
          return {
            text: `*${matchedServices[0].name}*, ${matchedServices[0].price || ''} ${matchedServices[0].duration ? matchedServices[0].duration + 'min' : ''}\n\n${matchedServices[0].description || 'Tap an option to proceed.'}`,
            source: 'hardcoded',
            intents: ['treatment_info'],
            cost_saved: 1,
            latency_ms: Date.now() - startTime,
            whatsappInteractive: getTreatmentInfoCard(matchedServices[0], 0)
          };
        }
        
        // Multiple treatments selected — show summary
        const { getMultiTreatmentButtons } = require('./whatsapp-interactive');
        const { sumServicePrices, formatPriceTotal } = require('../utils/price');
        // Resolve ALL selected names back to service objects: line items and
        // totals must cover previously-selected treatments too, not just the
        // ones matched in this message (v2.2.1 — totals previously dropped
        // everything except the latest pick).
        const selectedSvcs = allSelected
          .map(n => services.find(s => s.name === n))
          .filter(Boolean);
        const priceSum = sumServicePrices(selectedSvcs);
        const priceText = priceSum.hasPrice ? formatPriceTotal(priceSum.min, priceSum.max) : '';
        let totalDuration = 0;
        for (const svc of selectedSvcs) {
          totalDuration += parseInt(svc.duration) || 60;
        }
        
        return {
          text: `Great choices! I've selected ${allSelected.join(' + ')} for you.`,
          source: 'hardcoded',
          intents: ['treatment_info'],
          cost_saved: 1,
          latency_ms: Date.now() - startTime,
          whatsappInteractive: getMultiTreatmentButtons(selectedSvcs, totalDuration, priceText)
        };
      }
      
      // No treatment recognized — show category selection
      return showCategorySelection(clinicConfig, startTime);
    
    case BOOKING_STATES.TREATMENT_INFO:
      // User is viewing treatment details. Handle their action.
      // NOTE: book_this / add_another / back_list are handled by GLOBAL handlers at top of handleBookingFlow
      // This case only handles typed text fallbacks.
      const selectedTreatment = currentState.data?.selectedTreatment;
      const existingSelected = currentState.data?.selectedTreatments || [];
      const msgLower2 = message.toLowerCase().trim();
      
      // "Book This" — proceed with this treatment
      if (msgLower2.includes('book') && !msgLower2.includes('another') && !msgLower2.includes('add')) {
        const allTreatments = [...existingSelected];
        if (selectedTreatment && !allTreatments.includes(selectedTreatment)) {
          allTreatments.push(selectedTreatment);
        }
        const bookData = {
          ...currentState.data,
          treatment: selectedTreatment,
          treatments: allTreatments,
          selectedTreatments: allTreatments
        };
        // If date+time already collected, skip straight to confirmation
        if (bookData.date && bookData.time) {
          setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, bookData);
          return await buildConfirmationResponse(clinicConfig, patientPhone, bookData.date, bookData.time, allTreatments, startTime);
        }
        // If only date collected, ask for time
        if (bookData.date && !bookData.time) {
          setState(patientPhone, BOOKING_STATES.AWAITING_TIME, bookData);
          return {
            text: `What time on ${bookData.date} works for you?`,
            source: 'hardcoded',
            intents: ['time_request'],
            cost_saved: 1,
            latency_ms: Date.now() - startTime
          };
        }
        // Otherwise ask for date
        setState(patientPhone, BOOKING_STATES.AWAITING_DATE, bookData);
        const { getDateButtonOptions } = require('./whatsapp-interactive');
        const { getNextAvailableDates } = require('./availability-engine');
        try {
          const dates = await getNextAvailableDates(clinicConfig.id, allTreatments, clinicConfig, 3);
          if (dates.length > 0) {
            return {
              text: `When would you like to come in?`,
              source: 'hardcoded',
              intents: ['date_request'],
              cost_saved: 1,
              latency_ms: Date.now() - startTime,
              whatsappInteractive: getDateButtonOptions(dates)
            };
          }
        } catch (err) {
          console.error(`[TREATMENT_INFO] getNextAvailableDates error: ${err.message}`);
        }
        return {
          text: `When would you like to come in? (e.g., 'next Tuesday' or 'September 15')`,
          source: 'hardcoded',
          intents: ['date_request'],
          cost_saved: 1,
          latency_ms: Date.now() - startTime
        };
      }
      
      // "Add Another" — add current treatment to basket, go back to categories
      if (msgLower2.includes('add') || msgLower2.includes('another')) {
        const updatedSelected = [...existingSelected];
        if (selectedTreatment && !updatedSelected.includes(selectedTreatment)) {
          updatedSelected.push(selectedTreatment);
        }
        setState(patientPhone, BOOKING_STATES.SELECTING_CATEGORY, {
          ...currentState.data,
          selectedTreatments: updatedSelected,
          selectedTreatment: undefined
        });
        const selectedCount = updatedSelected.length;
        const suffix = selectedCount > 0 ? ` (you have ${selectedCount} in your basket)` : '';
        const catResponse = showCategorySelection(clinicConfig, startTime);
        catResponse.text = `${catResponse.text}${suffix}`;
        return catResponse;
      }
      
      // "Back" — return to treatment list
      if (msgLower2.includes('back')) {
        setState(patientPhone, BOOKING_STATES.AWAITING_TREATMENT, currentState.data);
        const category = currentState.data?.category;
        if (category) {
          const categoryServices = services.filter(s => getCategory(s) === category);
          const { getTreatmentsByCategoryMessage } = require('./whatsapp-interactive');
          return {
            text: `Here are our ${category} treatments:`,
            source: 'hardcoded',
            intents: ['category_selected'],
            cost_saved: 1,
            latency_ms: Date.now() - startTime,
            whatsappInteractive: getTreatmentsByCategoryMessage(category, categoryServices)
          };
        }
        return showCategorySelection(clinicConfig, startTime);
      }
      
      // Fallback — if they typed something else, try to interpret as booking intent
      return startBookingFlow(message, clinicConfig, patientPhone, conversationHistory, startTime);
    
    case BOOKING_STATES.EDITING_BOOKING:
      // User tapped Edit and chose what to change
      const editChoice = message.toLowerCase().trim();
      const editData = currentState.data;

      // v2.5.42: keep-words and the post-+15 bare ack are handled by the
      // hoisted edit-aware guard above the switch (they must work from
      // every edit state, not just this menu state, because tapping
      // "Change Time"/"Change Date" moves the patient into AWAITING_TIME/
      // AWAITING_DATE). Keep-style messages never reach the branches below.
      
      if (editChoice.includes('date') || editChoice === 'edit_date') {
        setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { ...editData, date: undefined, time: undefined });
        const { getDateButtonOptions } = require('./whatsapp-interactive');
        const { getNextAvailableDates } = require('./availability-engine');
        try {
          const treatments = editData.treatments || [editData.treatment];
          const dates = await getNextAvailableDates(clinicConfig.id, treatments, clinicConfig, 3);
          if (dates.length > 0) {
            return {
              text: `What date would you prefer?`,
              source: 'hardcoded',
              intents: ['date_change'],
              cost_saved: 1,
              latency_ms: Date.now() - startTime,
              whatsappInteractive: getDateButtonOptions(dates)
            };
          }
        } catch (err) {
          console.error(`[EDITING_BOOKING] getNextAvailableDates error: ${err.message}`);
        }
        return { text: `What date would you prefer?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      }
      
      if (editChoice.includes('time') || editChoice === 'edit_time') {
        setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { ...editData, time: undefined });
        const { getTimeSlotButtons } = require('./whatsapp-interactive');
        const { getAvailableSlots } = require('./availability-engine');
        const date = editData.date;
        try {
          const avail = await getAvailableSlots(clinicConfig.id, date, [editData.treatment], clinicConfig, editData.editBookingId || undefined);
          const slots = avail.slots || [];
          const label = avail.operatingHours || '';
          const editBody = `What time works better for you?${windowsLineFor(slots, [editData.treatment], clinicConfig.config?.services || clinicConfig.services)}`;
          return {
            text: editBody,
            source: 'hardcoded',
            intents: ['time_change'],
            cost_saved: 1,
            latency_ms: Date.now() - startTime,
            whatsappInteractive: getTimeSlotButtons(slots, label, editBody, date)
          };
        } catch (err) {
          console.error(`[EDITING_BOOKING] getAvailableSlots error: ${err.message}`);
          return {
            text: `What time works better for you? Please type a time (e.g., 2:30 PM).`,
            source: 'hardcoded',
            intents: ['time_change'],
            cost_saved: 1,
            latency_ms: Date.now() - startTime
          };
        }
      }
      
      if (editChoice.includes('treatment') || editChoice === 'edit_treatment') {
        setState(patientPhone, BOOKING_STATES.SELECTING_CATEGORY, editData);
        return showCategorySelection(clinicConfig, startTime);
      }
      
      if (editChoice.includes('name') || editChoice.includes('phone') || editChoice.includes('contact') || editChoice.includes('details') || editChoice === 'edit_namephone') {
        setState(patientPhone, BOOKING_STATES.AWAITING_NAMEPHONE, editData);
        return {
          // v2.3.6: same copy as the direct edit-details path (line ~561)
          text: `Please provide your updated name and phone number (e.g. "Tom Hands, 81234567"), if only one is changing, just give me that one.`,
          source: 'hardcoded',
          cost_saved: 1,
          latency_ms: Date.now() - startTime
        };
      }
      
      // Unrecognized edit choice — show edit menu again
      const { getEditMenuButtons } = require('./whatsapp-interactive');
      return {
        text: `What would you like to change?`,
        source: 'hardcoded',
        cost_saved: 1,
        latency_ms: Date.now() - startTime,
        whatsappInteractive: getEditMenuButtons()
      };
    
    case BOOKING_STATES.AWAITING_NAME: {
      // Customer was asked for their name before we create the booking
      const cancelWords = ['cancel', 'nevermind', 'never mind', 'forget it', 'stop'];
      if (cancelWords.some(w => msgLower === w || msgLower.startsWith(w + ' '))) {
        resetIdle(patientPhone);
        return { text: `No problem, I've cancelled that booking. Anything else I can help with?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      }

      const candidate = extractValidName(message, services);
      if (candidate) {
        setKnownName(patientPhone, candidate);
        const bookingData = { ...currentState.data, name: candidate };
        setState(patientPhone, BOOKING_STATES.READY_TO_BOOK, bookingData);
        return await attemptBooking(clinicConfig, patientPhone, bookingData, conversationHistory, startTime);
      }

      return {
        text: `Sorry, that doesn't look like a name. What name should the clinic use for your booking? (e.g., "Sarah Tan")`,
        source: 'hardcoded',
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    }

    case BOOKING_STATES.AWAITING_NAMEPHONE: {
      // User is updating name + phone during edit flow
      const cancelWords = ['cancel', 'nevermind', 'never mind', 'forget it', 'stop'];
      if (cancelWords.some(w => msgLower === w || msgLower.startsWith(w + ' '))) {
        resetIdle(patientPhone);
        return { text: `No problem, I've cancelled that change. Anything else I can help with?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
      }

      // Normalize input: replace line breaks, commas, semicolons, dashes, colons with spaces
      const rawText = typeof message === 'string' ? message : (message?.text || message?.body || '');
      const cleanText = rawText
        .replace(/[,;:\-–—]/g, ' ')   // separators → space
        .replace(/\n+/g, ' ')          // line breaks → space
        .replace(/\s+/g, ' ')          // collapse multiple spaces
        .trim();

      // Extract name and phone by finding a phone number at the END of the string.
      // Supports ALL international formats: +65 9123 4567, +1 (555) 555-5555,
      // +44 7911 123456, 91234567, 81234567, etc.
      let newName = null;
      let newPhone = null;

      const phonePatterns = [
        /(.+?)\s+(\+\d[\d\s\-().]{4,}\d)$/,        // +65 9123 4567, +1 (555) 555-5555, +44 7911 123456
        /(.+?)\s+(\d{4}[\s-]?\d{4})$/,              // 9123 4567, 9123-4567, 8123-4567
        /(.+?)\s+(\d{7,})$/                          // Any 7+ digit number at the end
      ];

      for (const pattern of phonePatterns) {
        const match = cleanText.match(pattern);
        if (match) {
          newName = match[1].trim();
          newPhone = match[2].replace(/[\s\-().]/g, '');
          break;
        }
      }

      // v2.3.5: bare single-value replies — the prompt says "if only one is
      // changing, just give me that one", so a lone phone or lone name must
      // parse; the untouched field is preserved from booking context below.
      if (!newPhone && /^\+?\d[\d\s\-().]{5,}\d$/.test(cleanText)) {
        newPhone = cleanText.replace(/[\s\-().]/g, '');
      }
      if (!newName && !newPhone && cleanText.length >= 2 && cleanText.length < 60 && !/^\d+$/.test(cleanText)) {
        newName = cleanText;
      }

      // If only phone found (no name), preserve existing name
      if (!newName && newPhone && currentState.data?.name) {
        newName = currentState.data.name;
      }
      // If only name found (no phone), preserve existing phone
      if (newName && !newPhone && currentState.data?.phone) {
        newPhone = currentState.data.phone;
      }

      if (newName && newPhone) {
        const editData = { ...currentState.data, name: newName, phone: newPhone };
        setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, editData);
        const { getConfirmationCard } = require('./whatsapp-interactive');
        const services = clinicConfig.config?.services || [];
        const treatments = Array.isArray(editData.treatments) ? editData.treatments : [editData.treatment];
        let totalDuration = 0;
        const matched = [];
        for (const t of treatments) {
          const svc = matchServiceByName(services, t);
          if (svc) { matched.push(svc); totalDuration += parseInt(svc.duration) || 60; }
        }
        const priceSum = sumServicePrices(matched);
        const totalPriceText = priceSum.hasPrice ? formatPriceTotal(priceSum.min, priceSum.max) : undefined;
        return {
          text: `Updated! Here's your booking summary:\n\n👤 ${newName}\n📱 ${newPhone}\n📅 ${editData.date} at ${editData.time}\n💆 ${editData.treatment}\n⏱️ ${totalDuration} mins\n💰 ${totalPriceText || '$' + (editData.price || 'TBD')}\n\nEverything look correct?`,
          source: 'hardcoded',
          cost_saved: 1,
          latency_ms: Date.now() - startTime,
          whatsappInteractive: getConfirmationCard({
            date: editData.date,
            time: editData.time,
            treatments: treatments,
            totalDuration: totalDuration || undefined,
            totalPrice: totalPriceText,
            priceIsRange: priceSum.isRange,
            customerName: newName,
            customerPhone: newPhone,
            clinicName: clinicConfig.name
          })
        };
      }

      return {
        text: `Please provide your name and phone number. You can use a comma, space, or line break to separate them (e.g., "Tom Hands, 81234567"):`,
        source: 'hardcoded',
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    }

    case BOOKING_STATES.AWAITING_CONFIRMATION:
      return await handleBookingConfirmation(message, clinicConfig, patientPhone, currentState, conversationHistory, startTime);
    
    case BOOKING_STATES.READY_TO_BOOK:
      return await attemptBooking(clinicConfig, patientPhone, currentState.data, conversationHistory, startTime);
  }
  
  // Fallback
  return await routeToOpenAI(message, clinicConfig, conversationHistory, [], startTime);
}

// ─── CATEGORY SELECTION HELPERS ──────────────────────────────────

/**
 * Chiro first-visit shortcut (v2.1.9): find the consultation service IF this
 * clinic has the feature enabled. Gated to chiropractic (or an explicit
 * config flag) so the live aesthetic clinic's flow stays byte-identical.
 */
function findConsultService(config) {
  const industry = (config?.industry || '').toLowerCase();
  const enabled = industry === 'chiropractic' || config?.quick_book_consultation === true;
  if (!enabled) return null;
  const services = config?.services || [];
  return services.find(s => /consult/i.test(s.name || '') || /consult/i.test(getCategory(s))) || null;
}

/**
 * One tap on "Book a Consultation" → straight to date picking, skipping the
 * category → treatment → details → Book This browse chain. Date/time/confirm
 * remain — the clinic-approval flow depends on them.
 */
async function startConsultQuickBook(clinicConfig, patientPhone, conversationHistory, startTime) {
  const svc = findConsultService(clinicConfig.config);
  if (!svc) return showCategorySelection(clinicConfig, startTime);
  const treatmentNames = [svc.name];
  // v2.3.1: NEVER discard what the patient already told us. Previously this
  // overwrote state with treatment-only — a patient who had given date+time
  // was asked for the date again (Ash's UVT Feedback 1).
  const { getState: _getStateQC } = require('./conversation-state');
  const prior = _getStateQC(patientPhone)?.data || {};
  const merged = { ...prior, treatment: svc.name, treatments: treatmentNames, selectedTreatments: treatmentNames };
  const base = { source: 'hardcoded', intents: ['quick_book_consultation'], cost_saved: 1, latency_ms: Date.now() - startTime };
  if (merged.date && merged.time) {
    setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, merged);
    const conf = await buildConfirmationResponse(clinicConfig, patientPhone, merged.date, merged.time, treatmentNames, startTime);
    return { ...conf, intents: ['quick_book_consultation'] };
  }
  if (merged.date && !merged.time) {
    setState(patientPhone, BOOKING_STATES.AWAITING_TIME, merged);
    try {
      const { getAvailableSlots } = require('./availability-engine');
      const { getTimeSlotButtons } = require('./whatsapp-interactive');
      const avail = await getAvailableSlots(clinicConfig.id, merged.date, treatmentNames, clinicConfig, merged.editBookingId || undefined);
      if (avail.available && avail.slots.length > 0) {
        const qcBody = `Great, ${svc.name} it is. Here are available times on ${merged.date}:${windowsLineFor(avail.slots, treatmentNames, clinicConfig.config?.services || clinicConfig.services) || `\n🕐 ${avail.operatingHours}`}`;
        return { ...base,
          text: qcBody,
          whatsappInteractive: getTimeSlotButtons(avail.slots, avail.operatingHours, qcBody, merged.date) };
      }
    } catch (e) {
      console.error(`[QUICK_CONSULT] getAvailableSlots error: ${e.message}`);
    }
    return { ...base, text: `Great, ${svc.name} it is. What time on ${merged.date} works for you?` };
  }
  setState(patientPhone, BOOKING_STATES.AWAITING_DATE, merged);
  const priceBit = [svc.price, svc.duration ? `${svc.duration} min` : null].filter(Boolean).join(', ');
  // v2.4.4: returning-patient check — "your first visit" assumes a brand-new
  // patient. Ash's UVT had an existing confirmed booking and the copy lied.
  // Any prior confirmed/completed visit → neutral framing. Fail-open to the
  // first-visit copy on error.
  let isReturning = false;
  try {
    const { supabase } = require('../supabase/client');
    const clinicId = clinicConfig.id || clinicConfig.client_id;
    const phoneDigits = String(patientPhone || '').replace(/\D/g, '');
    if (clinicId && phoneDigits) {
      const { data: priorAppts } = await supabase
        .from('appointments')
        .select('id')
        .eq('client_id', clinicId)
        .eq('customer_phone', phoneDigits)
        .in('status', ['confirmed', 'completed'])
        .limit(1);
      isReturning = !!(priorAppts && priorAppts.length > 0);
    }
  } catch (e) {
    console.error(`[QUICK_CONSULT] returning-patient check error: ${e.message}`);
  }
  const visitFrame = isReturning ? `the ${svc.name}` : `your first visit is the ${svc.name}`;
  try {
    const { getNextAvailableDates } = require('./availability-engine');
    const { getDateButtonOptions } = require('./whatsapp-interactive');
    const dateOptions = await getNextAvailableDates(clinicConfig.id, treatmentNames, clinicConfig, 3);
    if (dateOptions.length > 0) {
      return { ...base,
        text: `Great, ${visitFrame}${priceBit ? ` (${priceBit})` : ''}.\n\nWhich date works for you?`,
        whatsappInteractive: getDateButtonOptions(dateOptions) };
    }
  } catch (e) {
    console.error(`[QUICK_CONSULT] getNextAvailableDates error: ${e.message}`);
  }
  return { ...base, text: `${svc.name}, which date would you like? (e.g. "next Tuesday" or "30 Oct")` };
}

function showCategorySelection(clinicConfig, startTime) {
  const services = clinicConfig.config?.services || [];
  
  const categoriesMap = new Map();
  for (const s of services) {
    const cat = getCategory(s);
    if (!categoriesMap.has(cat)) {
      categoriesMap.set(cat, { id: cat, name: cat, count: 0 });
    }
    categoriesMap.get(cat).count++;
  }
  
  let categories = Array.from(categoriesMap.values());
  categories.sort((a, b) => {
    if (a.name === 'Other') return 1;
    if (b.name === 'Other') return -1;
    return a.name.localeCompare(b.name);
  });
  categories = categories.slice(0, 10);
  
  if (categories.length === 0) {
    return { text: 'Which treatment are you looking for?', source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }
  
  // When the consult quick-book row is pinned on top, drop the consultation
  // category itself from the list (Ash: "the other 3 categories can be in
  // the collapsible box") — but only if that category is JUST consultations.
  const consultService = findConsultService(clinicConfig.config);
  let shownCategories = categories;
  if (consultService) {
    const consultCat = getCategory(consultService);
    const catServices = services.filter(s => getCategory(s) === consultCat);
    if (/consult/i.test(consultCat) && catServices.every(s => /consult/i.test(s.name || ''))) {
      shownCategories = categories.filter(c => c.name !== consultCat);
    }
  }

  const { getCategoryListMessage } = require('./whatsapp-interactive');
  return {
    text: 'What type of treatment are you looking for?',
    source: 'hardcoded',
    intents: ['category_selection'],
    cost_saved: 1,
    latency_ms: Date.now() - startTime,
    whatsappInteractive: getCategoryListMessage(shownCategories, consultService)
  };
}

/**
 * Validate a reply given during AWAITING_NAME.
 * Accepts "Sarah", "Sarah Tan", "my name is Sarah Tan".
 * Rejects digits, service names, yes/no answers, and anything implausible.
 */
// v2.4.4: conservative token-stem service matching. Pure substring matching
// fails on plural/derivational variants — Ash's UVT typed "Chaps Adjustments"
// against service "Chiropractic Adjustment" and got nothing. Secondary pass:
// stem tokens (strip trailing 's' for len>3), drop generic words, and accept
// only a UNIQUE overlap — ambiguity falls through to the normal
// list/clarification flow rather than guessing the wrong service. The stem
// pass is gated to short queries (<=5 tokens): it exists for typed treatment
// NAMES, not free-form sentences.
const GENERIC_SERVICE_TOKENS = new Set(['treatment','treatments','session','sessions','therapy','service','services','appointment','appointments','booking','bookings','book','consultation','consultations','consult','visit','visits','package','packages','program','programme','slot','slots','price','prices','cost']);
function _stemToken(t) { return t.length > 3 ? t.replace(/s+$/, '') : t; }
function matchServiceByName(services, query) {
  if (!query) return null;
  const q = String(query).toLowerCase().trim();
  if (!q) return null;
  // Pass 1: legacy exact/substring behaviour — unchanged.
  const sub = (services || []).find(s =>
    s.name.toLowerCase() === q ||
    q.includes(s.name.toLowerCase()) ||
    s.name.toLowerCase().includes(q));
  if (sub) return sub;
  // Pass 2: conservative stem overlap, short queries only, unique hit only.
  const qTokens = q.split(/[^a-z0-9]+/).filter(Boolean);
  if (qTokens.length === 0 || qTokens.length > 5) return null;
  const qStems = new Set(qTokens.map(_stemToken).filter(t => t.length >= 4 && !GENERIC_SERVICE_TOKENS.has(t)));
  if (qStems.size === 0) return null;
  const hits = (services || []).filter(s => {
    const sStems = new Set((s.name || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(_stemToken).filter(t => t.length >= 4 && !GENERIC_SERVICE_TOKENS.has(t)));
    for (const t of qStems) if (sStems.has(t)) return true;
    return false;
  });
  return hits.length === 1 ? hits[0] : null;
}

function extractValidName(message, services = []) {
  let m = (message || '').trim();
  const prefixed = m.match(/(?:my name is|call me|name is|i am|i'm|its|it's)\s+(.+)/i);
  if (prefixed) m = prefixed[1].trim();
  m = m.replace(/[.!,?]+$/, '').trim();
  if (m.length < 2 || m.length > 40) return null;
  if (/\d/.test(m)) return null;
  if (!/^[A-Za-z][A-Za-z\s.'@-]*$/.test(m)) return null;
  if (isConfirmation(m) || isDenial(m)) return null;
  const lower = m.toLowerCase();
  if ((services || []).some(s => lower === s.name.toLowerCase() || (lower.length >= 4 && s.name.toLowerCase().includes(lower)))) return null;
  // Capitalize each word for storage ("sarah tan" → "Sarah Tan")
  return m.split(/\s+/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function extractCategoryId(message, services = []) {
  // Only match EXACT category names — not substrings
  // "Laser Skin Rejuvenation" should NOT match category "Laser"
  // Categories are derived from the clinic's OWN services (any industry —
  // chiropractic "Consultation"/"Adjustment" must match just like aesthetic
  // "Injectables"). The legacy list is only a fallback for unconfigured services.
  const known = new Set();
  for (const s of (services || [])) known.add(getCategory(s));
  for (const c of ['Injectables', 'Facials', 'Laser', 'Lifting & Tightening', 'Body', 'Skin', 'Other']) known.add(c);
  const lower = message.toLowerCase().trim();
  for (const cat of known) {
    if (lower === cat.toLowerCase()) return cat;
  }
  return null;
}

// ─── CONFIRMATION CARD ────────────────────────────────────────────

/**
 * v2.4.0: shared refusal builder — same-day alternatives first (the patient
 * wants THIS date), then next available dates, with honest reason copy.
 * Used by the confirmation-card gate AND the date-stage gates so every
 * refusal path behaves identically. `time` may be null (date-level refusal).
 */
async function slotRefusalResponse(clinicConfig, patientPhone, date, time, treatments, gate, startTime) {
  const failBase = { source: 'hardcoded', intents: ['slot_unavailable'], cost_saved: 1, latency_ms: Date.now() - startTime };
  const { formatDateStrDisplay: fmtGateDate } = require('../utils/date-helpers');
  // v2.5.44: gate reasons start capitalized ("That slot…", "The clinic…") —
  // lowercase the first letter so they sit correctly after "Sorry, ".
  const lcFirst = (s) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s);
  // v2.5.43: during an edit, alternatives must treat the patient's own
  // current slot as free, it is the slot being moved, not a rival booking.
  const editExcludeId = getState(patientPhone)?.data?.editBookingId || undefined;
  // Same-day alternatives first — only meaningful when a time was requested.
  if (time) {
    try {
      const { getAvailableSlots } = require('./availability-engine');
      const avail = await getAvailableSlots(clinicConfig.id, date, treatments, clinicConfig, editExcludeId);
      if (avail.available && avail.slots.length > 0) {
        const { getTimeSlotButtons } = require('./whatsapp-interactive');
        setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { date, treatment: treatments[0], treatments });
        const bodyTxt = `Sorry, ${lcFirst(gate.reason)} on ${fmtGateDate(date)}.${windowsLineFor(avail.slots, treatments, clinicConfig.config?.services || clinicConfig.services) || `\n🕐 ${avail.operatingHours}`}\n\nPick a time:`;
        return { ...failBase, text: bodyTxt, whatsappInteractive: getTimeSlotButtons(avail.slots, avail.operatingHours, bodyTxt, date) };
      }
    } catch (altErr) {
      console.error('[CONFIRM_GATE] same-day alternatives failed:', altErr.message);
    }
  }
  // Whole day is out — offer the next dates that DO have room.
  try {
    const { getNextAvailableDates } = require('./availability-engine');
    const { getDateButtonOptions } = require('./whatsapp-interactive');
    const dateOptions = await getNextAvailableDates(clinicConfig.id, treatments, clinicConfig, 3);
    setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { treatment: treatments[0], treatments });
    const txt = `Sorry, ${lcFirst(gate.reason)}. Here are the next available dates:`;
    if (dateOptions.length > 0) {
      return { ...failBase, text: txt, whatsappInteractive: getDateButtonOptions(dateOptions) };
    }
    return { ...failBase, text: `Sorry, ${lcFirst(gate.reason)}. Please suggest another date.` };
  } catch (altErr2) {
    console.error('[CONFIRM_GATE] next-dates alternatives failed:', altErr2.message);
    setState(patientPhone, BOOKING_STATES.AWAITING_DATE, { treatment: treatments[0], treatments });
    return { ...failBase, text: `Sorry, ${lcFirst(gate.reason)}. Which other date works for you?` };
  }
}

async function buildConfirmationResponse(clinicConfig, patientPhone, date, time, treatments, startTime) {
  const services = clinicConfig.config?.services || [];
  let totalDuration = 0;
  const matched = [];

  for (const t of treatments) {
    const svc = matchServiceByName(services, t);
    if (svc) {
      matched.push(svc);
      totalDuration += parseInt(svc.duration) || 60;
    }
  }

  // ── v2.3.9: SELECTION-TIME GATE ─────────────────────────────────
  // The moment date+time are known (typed OR tapped), validate BEFORE any
  // confirm UI renders. Ash's repro: he typed "Tomorrow at 10am" on a day
  // the date-list had already excluded as fully blocked — the system showed
  // a Confirm card anyway and only refused when he tapped it. The patient
  // must be stopped HERE, with working alternatives. Fail-open: the
  // write-time gates (bot-engine / function-handlers createBooking) still
  // protect every insert if this check itself errors.
  try {
    const { validateBookingSlot } = require('./availability-engine');
    // v2.5.43 (Ash UVT, 15 Dec): a treatment/date/time change that keeps the
    // patient's own slot was refused as "taken by another booking" — the
    // patient's OWN booking. Exclude it exactly like updateBooking does.
    const editExcludeId = getState(patientPhone)?.data?.editBookingId || undefined;
    const gate = await validateBookingSlot(clinicConfig.id, date, time, totalDuration || 60, clinicConfig, editExcludeId);
    if (!gate.ok) {
      console.log(`[CONFIRM_GATE] BLOCKED, date:${date} time:${time} reason:${gate.reason}`);
      return await slotRefusalResponse(clinicConfig, patientPhone, date, time, treatments, gate, startTime);
    }
    console.log(`[CONFIRM_GATE] slot FREE for ${date} ${time}, proceeding to confirmation`);
  } catch (gateErr) {
    console.error('[CONFIRM_GATE] selection-time validation failed (fail-open):', gateErr.message);
    // v2.4.0: fail-open must never be SILENT — alert so a broken gate is
    // found in minutes, not by a patient booking into a blocked slot.
    try {
      const { notifyAdmin } = require('../monitoring/audit-system');
      await notifyAdmin(`⚠️ Booking gate ERROR (fail-open), confirmation gate threw for clinic ${clinicConfig.id} on ${date} ${time}: ${gateErr.message}`);
    } catch { /* alerting must never break booking */ }
  }

  // Range-aware total: fixed prices sum to one number, ranges sum to min–max
  const priceSum = sumServicePrices(matched);
  const totalPriceText = priceSum.hasPrice ? formatPriceTotal(priceSum.min, priceSum.max) : undefined;

  const { getConfirmationCard } = require('./whatsapp-interactive');
  const customerName = getKnownName(patientPhone) || null;
  return {
    text: `Booking summary: ${treatments.join(' + ')} on ${date || 'TBD'} at ${time || 'TBD'}`,
    source: 'hardcoded',
    intents: ['booking_summary'],
    cost_saved: 1,
    latency_ms: Date.now() - startTime,
    whatsappInteractive: getConfirmationCard({
      date,
      time,
      treatments,
      totalDuration: totalDuration || undefined,
      totalPrice: totalPriceText,
      priceIsRange: priceSum.isRange,
      customerName,
      customerPhone: patientPhone,
      clinicName: clinicConfig.name
    })
  };
}

async function attemptBooking(clinicConfig, patientPhone, fields, conversationHistory, startTime) {
  // Validate fields
  if (!fields.date || !fields.time || !fields.treatment) {
    const missing = [];
    if (!fields.date) missing.push('date');
    if (!fields.time) missing.push('time');
    if (!fields.treatment) missing.push('treatment');
    return { text: `I'm missing your ${missing.join(' and ')}. Could you provide those?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }
  
  // ── MATCH ALL TREATMENTS (multi-treatment support) ──
  const services = clinicConfig.config?.services || clinicConfig.services || [];
  const requestedTreatments = fields.treatments || [fields.treatment];
  
  const matchedServices = [];
  const notFound = [];
  
  for (const req of requestedTreatments) {
    const matched = matchServiceByName(services, req);
    if (matched) {
      matchedServices.push(matched);
    } else {
      notFound.push(req);
    }
  }
  
  if (matchedServices.length === 0) {
    const serviceList = services.map(s => s.name).join(', ');
    setState(patientPhone, BOOKING_STATES.AWAITING_TREATMENT, { date: fields.date, time: fields.time });
    return { text: `I couldn't find "${requestedTreatments.join(', ')}" in our services. We offer: ${serviceList}. Which one would you like?`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }
  
  // ── DIRECT BOOKING CREATION ──
  // Sum durations for multiple treatments
  const totalDuration = matchedServices.reduce((sum, s) => sum + (parseInt(s.duration) || 60), 0);
  const serviceNames = matchedServices.map(s => s.name).join(' + ');
  
  // Name resolution order: explicit in message → asked during booking
  // (AWAITING_NAME stored it) → WhatsApp profile name → history → Guest
  let patientName = fields.name || getKnownName(patientPhone) || null;
  if (!patientName && conversationHistory.length > 0) {
    for (const turn of conversationHistory.slice(-4).reverse()) {
      if (turn.ai && turn.ai.includes('name')) {
        const userReply = turn.user || '';
        if (userReply.length > 1 && userReply.length < 40 && !userReply.match(/^\d/)) {
          patientName = userReply.trim();
          break;
        }
      }
    }
  }
  patientName = patientName || 'Guest';

  // Range-aware estimated total (fixed prices sum; ranges sum to min–max)
  const priceSum = sumServicePrices(matchedServices);
  const priceText = priceSum.hasPrice ? formatPriceTotal(priceSum.min, priceSum.max) : null;

  // ── EDIT MODE: update the existing booking in place ──
  // editBookingId rides the state data from startEditBookingFlow (setState
  // merges, so it survives every transition). Confirming an edit must UPDATE
  // the row — never INSERT a duplicate booking.
  if (fields.editBookingId) {
    try {
      const { updateBooking } = require('./expert-system/function-handlers');
      // v2.3.5: a phone entered in AWAITING_NAMEPHONE is a REAL change request
      // (approved rule: allow with warning) — previously the sender's own
      // number was always written back, silently discarding the new one.
      const senderDigits = String(patientPhone).replace(/\D/g, '');
      const enteredDigits = fields.phone ? String(fields.phone).replace(/\D/g, '') : '';
      const phoneChanged = enteredDigits && enteredDigits !== senderDigits;
      const editResult = await updateBooking({
        client_id: clinicConfig.id,
        appointment_id: fields.editBookingId,
        date: fields.date,
        time: fields.time,
        service: serviceNames,
        duration: totalDuration,
        name: patientName,
        phone: phoneChanged ? enteredDigits : senderDigits,
      });
      if (editResult.success) {
        resetIdle(patientPhone);
        const reconfirm = editResult.changed
          ? `The clinic will review and re-confirm the updated details shortly.`
          : `Your booking details are up to date.`;
        const phoneWarning = phoneChanged
          ? `\n\n📱 Heads up: once the clinic verifies it, future confirmations and reminders will go to your new number (${enteredDigits}), this chat stays on the current one.`
          : '';
        const { formatDateStrDisplay: _fmtUpdD, normalizeTimeStr: _fmtUpdT } = require('../utils/date-helpers');
        return {
          text: `✅ Done, your booking has been updated:\n\n👤 ${patientName}\n💆 ${serviceNames}\n📅 ${_fmtUpdD(fields.date)}\n🕐 ${_fmtUpdT(fields.time)}\n\n${reconfirm}${phoneWarning}`,
          source: 'hardcoded',
          intents: ['booking_updated'],
          cost_saved: 0.5,
          latency_ms: Date.now() - startTime
        };
      }
      // Update failed — keep the edit state so the patient can retry
      setState(patientPhone, BOOKING_STATES.EDITING_BOOKING, {
        editBookingId: fields.editBookingId,
        editOriginal: fields.editOriginal,
        date: fields.date,
        time: fields.time,
        treatment: fields.treatment,
        treatments: fields.treatments,
        name: patientName,
      });
      return {
        text: `I couldn't update your booking: ${editResult.error}`,
        source: 'hardcoded',
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    } catch (editErr) {
      console.error('[attemptBooking] Edit-in-place failed:', editErr.message);
      return {
        text: `I had trouble updating your booking. Please try again in a moment.`,
        source: 'hardcoded',
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    }
  }

  try {
    const { createBooking } = require('./expert-system/function-handlers');
    const result = await createBooking({
      client_id: clinicConfig.id,
      customer_name: patientName,
      customer_phone: patientPhone,
      service_name: serviceNames,
      appointment_date: fields.date,
      appointment_time: fields.time,
      duration: totalDuration,
      notes: `Total duration: ${totalDuration}mins.${priceText ? ` Est. total: ${priceText}${priceSum.isRange ? ' (range, final price confirmed at clinic)' : ''}.` : ''} ${notFound.length > 0 ? 'Not found: ' + notFound.join(', ') : ''}`
    });
    
    if (result.success) {
      resetIdle(patientPhone);
      const multiNote = matchedServices.length > 1 ? ` (${totalDuration}mins total)` : '';
      // v2.3.3 (Ash, calendar-sync feedback): the booking is still PENDING
      // clinic approval here — say so honestly, and do NOT attach the
      // "Add to Calendar" button. The calendar CTA now goes out with the
      // post-approval confirmation (sendApprovalConfirmation), so an
      // unapproved booking never lands in the patient's calendar.
      const bookingRef = result.bookingId || result.id || `PX-${Date.now().toString(36).toUpperCase()}`;
      const priceLine = priceText ? `\n💰 ${priceText}${priceSum.isRange ? ' (final price confirmed at the clinic)' : ''}` : '';
      // v2.5.43: same ISO-date wart fix as the 24h reminder (v2.5.39) —
      // patients see "Wed, 16 Dec 2026", not "2026-12-16".
      const { formatDateStrDisplay: _fmtRecD, normalizeTimeStr: _fmtRecT } = require('../utils/date-helpers');
      return {
        text: `✅ Booking request received!\n\n👤 ${patientName}\n📱 +${String(patientPhone).replace(/^\+/, '')}\n💆 ${serviceNames}${multiNote}\n📅 ${_fmtRecD(fields.date)}\n🕐 ${_fmtRecT(fields.time)}${priceLine}\n\n⏳ The clinic will confirm within 30 minutes, your calendar invite arrives with the confirmation.\n\nRef: ${bookingRef}`,
        source: 'hardcoded',
        cost_saved: 0.5,
        latency_ms: Date.now() - startTime,
        followUp: {
          text: `Need to reschedule? Just let us know. We recommend arriving 10 minutes early.`,
          delayMs: 2000
        }
      };
    } else {
      // Preserve state so user can change date/time/treatment and retry
      setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, {
        date: fields.date,
        time: fields.time,
        treatment: matchedServices[0]?.name || fields.treatment,
        treatments: matchedServices.length > 0 ? matchedServices.map(s => s.name) : (fields.treatments || [fields.treatment]),
        name: patientName
      });
      return {
        text: `I couldn't complete the booking: ${result.error}. You can change the date, time, or treatment and try again.`,
        source: 'hardcoded',
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    }
  } catch (err) {
    console.error('[attemptBooking] Direct booking failed:', err.message);
    // Preserve state so user can retry with different details
    setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, {
      date: fields.date,
      time: fields.time,
      treatment: matchedServices[0]?.name || fields.treatment,
      treatments: matchedServices.length > 0 ? matchedServices.map(s => s.name) : (fields.treatments || [fields.treatment]),
      name: patientName
    });
    return {
      text: `I had trouble completing your booking. You can change the date, time, or treatment and try again.`,
      source: 'hardcoded',
      cost_saved: 1,
      latency_ms: Date.now() - startTime
    };
  }
}

// v2.3.9: the CALENDAR HEALTH TRACKER block that lived here was deleted —
// its only consumer was the duplicate availability validator in
// buildBookingSummary, replaced by the unified validateBookingSlot gate
// (which is fail-open by design and needs no health bookkeeping).

// ─── BOOKING CONFIRMATION SUMMARY ────────────────────────────────
// Builds a detailed booking summary for patient confirmation.
// Includes: treatments, prices, total duration, date/time.
// For clinics without Google Calendar: always shows "subject to clinic confirmation"

async function buildBookingSummary(clinicConfig, date, time, treatments, services, excludeBookingId) {
  const matchedServices = [];
  let totalDuration = 0;

  for (const t of treatments) {
    const svc = matchServiceByName(services, t);
    if (svc) {
      matchedServices.push(svc);
      totalDuration += parseInt(svc.duration) || 60;
    }
  }

  const priceSum = sumServicePrices(matchedServices);

  const serviceLines = matchedServices.map(s => {
    const price = s.price ? ` (${s.price}${s.price_unit ? '/' + s.price_unit : ''})` : '';
    const dur = s.duration ? `, ${s.duration}mins` : '';
    return `• ${s.name}${price}${dur}`;
  }).join('\n');

  const priceLine = priceSum.hasPrice
    ? `\n💰 Total: ~${formatPriceTotal(priceSum.min, priceSum.max, 'S$')}${priceSum.isRange ? ' (final price confirmed at the clinic)' : ''}`
    : '';
  const durLine = totalDuration > 0 ? `\n⏱ Total duration: ${totalDuration}mins` : '';
  
  // ── Availability advisory (v2.3.9: unified gate) ──
  // Was: a second, divergent validator using calendar-service.isSlotAvailable
  // — blind to all-day events (bEnd computed as midnight = 0) and comparing
  // times in server-UTC. Now the SAME gate that protects writes advises here.
  let availabilityNote = '';
  let confirmationNote = '';
  const clinicId = clinicConfig.id || 'unknown';
  try {
    const { validateBookingSlot, getAvailableSlots } = require('./availability-engine');
    // v2.5.43: excludeBookingId lets an edit summary treat the patient's own
    // slot as free (updateBooking already excludes it at write time).
    const gate = await validateBookingSlot(clinicId, date, time, totalDuration || 60, clinicConfig, excludeBookingId);
    if (!gate.ok) {
      availabilityNote = `\n\n⚠️ ${gate.reason}.`;
      try {
        const avail = await getAvailableSlots(clinicId, date, treatments, clinicConfig, excludeBookingId);
        if (avail.available && avail.slots.length > 0) {
          const altText = avail.slots.slice(0, 2).map((s, i) => `${i + 1}. ${s}`).join('\n');
          availabilityNote += ` Available that day:\n${altText}\n\nReply with the number (1 or 2) or suggest another time.`;
        } else {
          availabilityNote += ` Please suggest another date or time.`;
        }
      } catch (altErr) {
        availabilityNote += ` Please suggest another date or time.`;
      }
    }
  } catch (err) {
    // Advisory failed — the write-time gate still protects the insert.
    console.log(`[BOOKING_SUMMARY] availability advisory failed (fail-open): ${err.message}`);
    confirmationNote = '\n\n⏳ This booking is subject to clinic confirmation.';
  }
  
  // Multi-treatment warning
  let multiNote = '';
  if (totalDuration > 120) {
    multiNote = `\n\n⚠️ This will take ${totalDuration} minutes. Would you prefer to split into 2 separate appointments? Reply SPLIT if yes.`;
  }
  
  return `Please confirm your booking:\n\n${serviceLines}${priceLine}${durLine}\n📅 ${date} at ${time}${availabilityNote}${confirmationNote}${multiNote}\n\nReply YES to confirm, or NO to make changes.`;
}

// ─── BOOKING CONFIRMATION HANDLER ────────────────────────────────
// Handles patient response to booking summary (Yes/No/change request)

async function handleBookingConfirmation(message, clinicConfig, patientPhone, currentState, conversationHistory, startTime) {
  const lower = message.toLowerCase().trim();
  const data = currentState.data;
  
  // Check for "split" request (multi-treatment too long)
  if (lower.includes('split')) {
    resetIdle(patientPhone);
    return {
      text: `No problem! Let me know which treatment you'd like to book first, and we can schedule the second one separately.`,
      source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime
    };
  }
  
  // Check for alternative slot selection ("1", "2", "first one", etc.)
  const altMatch = lower.match(/^\s*(1|2|first|second)\s*$/i);
  if (altMatch) {
    // Patient selected an alternative slot — need to update the time
    // For now, ask them to specify the time
    return {
      text: `Got it! What time would you prefer?`,
      source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime
    };
  }
  
  // YES — create the booking (after we have a name for the clinic)
  if (isConfirmation(message)) {
    const knownName = data.name || getKnownName(patientPhone);
    if (!knownName) {
      // The clinic needs a name to schedule / call back. Ask once, then book.
      setState(patientPhone, BOOKING_STATES.AWAITING_NAME, data);
      return {
        text: `Almost done! 👤 May I have your name for the booking?\n\n(Your WhatsApp number is saved automatically, the clinic will use it to confirm or call you back.)`,
        source: 'hardcoded',
        intents: ['name_request'],
        cost_saved: 1,
        latency_ms: Date.now() - startTime
      };
    }
    return await attemptBooking(clinicConfig, patientPhone, { ...data, name: knownName }, conversationHistory, startTime);
  }
  
  // CANCEL — user tapped "Cancel booking" or typed cancel
  if (lower === 'cancel' || lower === 'cancel booking' || lower.startsWith('cancel ')) {
    resetIdle(patientPhone);
    return {
      text: `No problem, I've cancelled that booking. Let me know if you need anything else.`,
      source: 'hardcoded',
      cost_saved: 1,
      latency_ms: Date.now() - startTime
    };
  }
  
  // NO / EDIT / CHANGE — ask what to change (with interactive buttons)
  if (isDenial(message) || lower.includes('edit') || lower === 'edit' || lower.includes('change')) {
    setState(patientPhone, BOOKING_STATES.EDITING_BOOKING, data);
    const { getEditMenuButtons } = require('./whatsapp-interactive');
    return {
      text: `No problem! What would you like to change?`,
      source: 'hardcoded',
      intents: ['edit_booking'],
      cost_saved: 1,
      latency_ms: Date.now() - startTime,
      whatsappInteractive: getEditMenuButtons()
    };
  }
  
  // Check if patient specified a change (e.g. "Can I change to 3pm?", "Make it Tuesday instead")
  const changeFields = extractBookingFields(message, clinicConfig.config?.services || []);
  
  if (changeFields.date && !changeFields.time) {
    // Only date changed
    setState(patientPhone, BOOKING_STATES.AWAITING_TIME, { 
      ...data, 
      date: changeFields.date 
    });
    return {
      text: `Sure, ${changeFields.date} works. What time would you prefer?`,
      source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime
    };
  }
  
  if (changeFields.time && !changeFields.date) {
    // Only time changed
    setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, {
      ...data,
      time: changeFields.time
    });
    const services = clinicConfig.config?.services || [];
    const summary = await buildBookingSummary(clinicConfig, data.date, changeFields.time, data.treatments || [data.treatment], services, data.editBookingId || undefined);
    return { text: summary, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }
  
  if (changeFields.treatment) {
    // Treatment changed
    setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, {
      ...data,
      treatment: changeFields.treatment,
      treatments: changeFields.treatments || [changeFields.treatment]
    });
    const services = clinicConfig.config?.services || [];
    const newTreatments = changeFields.treatments || [changeFields.treatment];
    const summary = await buildBookingSummary(clinicConfig, data.date, data.time, newTreatments, services, data.editBookingId || undefined);
    return { text: summary, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }
  
  if (changeFields.date && changeFields.time) {
    // Both changed
    setState(patientPhone, BOOKING_STATES.AWAITING_CONFIRMATION, {
      ...data,
      date: changeFields.date,
      time: changeFields.time
    });
    const services = clinicConfig.config?.services || [];
    const summary = await buildBookingSummary(clinicConfig, changeFields.date, changeFields.time, data.treatments || [data.treatment], services, data.editBookingId || undefined);
    return { text: summary, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
  }
  
  // Ambiguous response — repeat the summary
  const services = clinicConfig.config?.services || [];
  const summary = await buildBookingSummary(clinicConfig, data.date, data.time, data.treatments || [data.treatment], services, data.editBookingId || undefined);
  return { text: `Sorry, I didn't catch that. ${summary}`, source: 'hardcoded', cost_saved: 1, latency_ms: Date.now() - startTime };
}

// ─── OPENAI ROUTING ──────────────────────────────────────────────
// CRITICAL: This function does NOT call OpenAI itself.
// Instead it signals bot-engine to handle the message via its
// expert system (which has full function calling for booking,
// pricing, availability, etc.). This prevents:
//   1. Duplicate OpenAI calls (smart router + bot-engine)
//   2. Missing function calling (booking can't execute without it)
//   3. Inappropriate greetings (expert system has better context)

async function routeToOpenAI(message, clinicConfig, conversationHistory, matchedIntents, startTime) {
  // Return signal to bot-engine: "not handled by smart router, use expert system"
  // Bot-engine in processMessage() checks:
  //   if (routerResult.source === 'hardcoded' && routerResult.text) → use hardcoded
  //   else → fall through to expert system with function calling
  // By returning source: 'openai' and text: null, we force the fallthrough.
  return {
    text: null,
    source: 'openai',
    intents: matchedIntents.map(i => i.intent || i),
    cost_saved: 0,
    latency_ms: Date.now() - startTime
  };
}

// ─── LEGACY EXPORTS ──────────────────────────────────────────────

// For backward compatibility with any code still using composeResponse
async function composeResponse(responses, message, clinicConfig) {
  if (responses.length === 1) return responses[0];
  if (responses.length === 2) return `${responses[0]}\n\nAlso, ${responses[1]}`;
  return responses.join('. ');
}

module.exports = { routeMessage, composeResponse, findConsultService, matchServiceByName };
