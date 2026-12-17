/**
 * Moon Hands — Intent Handlers
 * Hardcoded response generators for common patient queries.
 * All responses use clinic-specific config — never generic.
 * 
 * Each handler receives: { message, clinicConfig, patientPhone, params, conversationHistory }
 * Returns: string response or null (if handler can't answer)
 * 
 * CRITICAL: clinicConfig from DB has structure { id, name, slug, config: { services, faqs, ... } }
 * Use getConfig(clinicConfig, 'services') to access — NEVER getConfig(clinicConfig, 'services') directly.
 */

const { supabase } = require('../supabase/client');

// ─── CONFIG ACCESS HELPER ────────────────────────────────────────
// clinicConfig from DB = { id, name, slug, config: { services, faqs, ... } }
// This helper handles both nested (config.services) and flat (services) formats.
function getConfig(clinicConfig, key) {
  if (!clinicConfig) return null;
  // Try nested config first (correct DB structure)
  if (clinicConfig.config && clinicConfig.config[key] !== undefined) {
    return clinicConfig.config[key];
  }
  // Fallback to flat access (legacy / direct property)
  return clinicConfig[key] !== undefined ? clinicConfig[key] : null;
}

// ─── OPENING HOURS VALIDATION ────────────────────────────────────
// Checks if a given time falls within the clinic's operating hours for a day.
// Returns { isOpen: boolean, openTime: string, closeTime: string } 
function isTimeWithinHours(timeStr, dayName, operatingHours) {
  if (!operatingHours || !Array.isArray(operatingHours)) {
    return { isOpen: true }; // Default to open if no hours configured
  }
  
  // Normalize day name
  const day = (dayName || '').toLowerCase().trim();
  const dayEntry = operatingHours.find(h => 
    h.day && h.day.toLowerCase() === day
  );
  
  if (!dayEntry || !dayEntry.isOpen) {
    return { isOpen: false, openTime: null, closeTime: null, reason: 'Closed' };
  }
  
  if (!timeStr || !dayEntry.open_time || !dayEntry.close_time) {
    return { isOpen: true, openTime: dayEntry.open_time, closeTime: dayEntry.close_time };
  }
  
  // Parse times for comparison
  const parseMin = (t) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  };
  
  try {
    const requestMin = parseMin(timeStr);
    const openMin = parseMin(dayEntry.open_time);
    const closeMin = parseMin(dayEntry.close_time);
    
    const isOpen = requestMin >= openMin && requestMin < closeMin;
    return { 
      isOpen, 
      openTime: dayEntry.open_time, 
      closeTime: dayEntry.close_time,
      reason: isOpen ? null : (requestMin < openMin ? 'Before opening' : 'After closing')
    };
  } catch {
    return { isOpen: true, openTime: dayEntry.open_time, closeTime: dayEntry.close_time };
  }
}

// ─── HANDLER REGISTRY ─────────────────────────────────────────────

const HANDLERS = {
  greeting: handleGreeting,
  goodbye: handleGoodbye,
  operating_hours: handleOperatingHours,
  location: handleLocation,
  location_inquiry: handleLocation,                // "Where are you located?" → same as location
  pricing_specific: handlePricingSpecific,
  pricing_general: handlePricingGeneral,
  pricing_inquiry: handlePricingGeneral,        // "What are your prices?" → same as pricing_general
  service_inquiry: handleServiceInquiry,
  service_list: handleServiceList,
  treatment_enquiry: handleServiceList,        // "What treatments do you offer?"
  treatment_info: handleServiceInquiry,         // "Tell me about Botox"
  booking_request: handleBookingRequest,
  cancel_request: handleCancelRequest,
  reschedule_request: handleRescheduleRequest,
  check_appointment: handleCheckAppointment,
  faq_prep: handleFaqPrep,
  faq_aftercare: handleFaqAftercare,
  faq: handleFaqPrep,                               // "Common Questions" button → general FAQ
  language_switch: handleLanguageSwitch,
  human_handoff: handleHumanHandoff,
  waitlist_request: handleWaitlistRequest,
};

/**
 * Execute a handler by intent name.
 */
async function executeHandler(intentName, context) {
  const handler = HANDLERS[intentName];
  if (!handler) {
    console.log(`[HANDLER] No handler for intent: ${intentName}`);
    return null;
  }
  
  try {
    const response = await handler(context);
    if (response) {
      console.log(`[HANDLER] ${intentName} → responded`);
    }
    return response;
  } catch (err) {
    console.error(`[HANDLER] Error in ${intentName}:`, err.message);
    return null;
  }
}

// ─── GREETING ─────────────────────────────────────────────────────

function handleGreeting({ clinicConfig }) {
  const name = clinicConfig.clinic_name || clinicConfig.name || 'our clinic';
  const agentName = getConfig(clinicConfig, 'agent_name') || 'Sophia';
  
  // Build interactive list menu (always included — even with custom greeting)
  const { getWelcomeList } = require('./whatsapp-interactive');
  const welcomeList = getWelcomeList(name, agentName, getConfig(clinicConfig, 'industry'));
  console.log(`[HANDLER:greeting] Built welcomeList, type=${welcomeList?.type}, interactive=${welcomeList?.interactive?.type}`);
  
  // If clinic has a custom greeting, use it but still attach interactive menu
  const customGreeting = getConfig(clinicConfig, 'greeting');
  if (customGreeting) {
    const result = {
      text: customGreeting.replace(/{businessName}/g, name),
      whatsappInteractive: welcomeList
    };
    console.log(`[HANDLER:greeting] Returning object with text_len=${result.text.length}, hasInteractive=${!!result.whatsappInteractive}`);
    return result;
  }
  
  // Fallback: generate a simple greeting with interactive menu
  const treatments = getTopTreatments(clinicConfig, 3);
  const text = treatments 
    ? `Hey there! Welcome to ${name} ✨ I'm ${agentName}, your virtual receptionist. I can help you book appointments, check prices, or answer questions about our treatments like ${treatments}. What brings you in today?`
    : `Hey there! Welcome to ${name} ✨ I'm ${agentName}, your virtual receptionist. I can help you with bookings, treatment info, or pricing. What can I do for you?`;
  
  const result = { text, whatsappInteractive: welcomeList };
  console.log(`[HANDLER:greeting] Returning fallback object with hasInteractive=${!!result.whatsappInteractive}`);
  return result;
}

// ─── GOODBYE ──────────────────────────────────────────────────────

function handleGoodbye({ clinicConfig }) {
  return `You're welcome! If you need anything else, just message us here. Have a great day! 😊`;
}

// ─── OPERATING HOURS ──────────────────────────────────────────────

function handleOperatingHours({ clinicConfig }) {
  const hours = getConfig(clinicConfig, 'operating_hours');
  if (!hours) {
    return `We're open during regular business hours. Would you like me to check availability for a specific date?`;
  }
  
  // Format: "Mon-Fri 9am-6pm, Sat 9am-2pm, Sun Closed"
  return `Our operating hours are:
${formatOperatingHours(hours)}

Would you like to check available slots?`;
}

function formatOperatingHours(hours) {
  if (!hours) return 'Please contact us for our hours.';
  if (typeof hours === 'string') return hours;
  // Live data shape: array of {day, isOpen, open_time, close_time}
  if (Array.isArray(hours)) {
    return hours
      .map(h => `• ${h.day}: ${h.isOpen === false ? 'Closed' : `${h.open_time}–${h.close_time}`}`)
      .join('\n');
  }
  if (typeof hours === 'object') {
    return Object.entries(hours)
      .map(([day, time]) => `• ${day}: ${time}`)
      .join('\n');
  }
  return 'Please contact us for our hours.';
}

// ─── LOCATION ─────────────────────────────────────────────────────

function handleLocation({ clinicConfig, message }) {
  // v2.5.20 (F9): REAL config fields only. The old mock fallbacks (a fake
  // River Valley address, fake MRT/landmark/parking/phone) fired PER-FIELD
  // whenever a clinic skipped an OPTIONAL onboarding field (landmarks,
  // parking, mrt save as '') — patients got fabricated directions stitched
  // into the clinic's real address. Post-v2.5.7 there is no demo
  // impersonation left to justify mocks.
  const address = clinicConfig.address || clinicConfig.config?.address;
  const landmarks = clinicConfig.landmarks || clinicConfig.config?.landmarks;
  const parking = clinicConfig.parking_info || clinicConfig.config?.parking_info;
  const mrt = clinicConfig.nearest_mrt || clinicConfig.config?.nearest_mrt;
  const phone = clinicConfig.phone || clinicConfig.config?.phone || clinicConfig.whatsapp_number;
  const hours = clinicConfig.operating_hours || clinicConfig.config?.operating_hours;

  if (!address) {
    return phone
      ? `I don't have our full address on file right now, please contact us at ${phone} and we'll get you directions.`
      : `I don't have our location details on file right now, please contact the clinic directly and we'll point you the right way.`;
  }

  let response = '';

  response += `We're located at:\n📍 ${address}`;

  if (mrt) {
    response += `\n\n🚇 Nearest MRT: ${mrt}`;
  }

  if (landmarks) {
    response += `\n🏢 Nearby: ${landmarks}`;
  }

  if (parking) {
    response += `\n🅿️ Parking: ${parking}`;
  }

  if (phone) {
    response += `\n\n📞 Contact: ${phone}`;
  }

  // Add operating hours if available
  if (hours && Array.isArray(hours) && hours.length > 0) {
    const today = new Date().toLocaleDateString('en-SG', { weekday: 'long' });
    const todayHours = hours.find(h => h.day === today);
    if (todayHours) {
      response += `\n\n🕐 Hours today (${today}): ${todayHours.isOpen ? todayHours.open_time + ', ' + todayHours.close_time : 'Closed'}`;
    }
  }
  
  response += `\n\nWould you like directions from a specific location?`;
  return response;
}

// ─── PRICICING SPECIFIC ──────────────────────────────────────────

function handlePricingSpecific({ clinicConfig, params }) {
  const requestedTreatment = params?.treatment;
  const services = getConfig(clinicConfig, 'services') || [];
  
  if (!requestedTreatment) {
    return `I'd be happy to share our pricing. Which treatment are you interested in?`;
  }
  
  // Find matching service (fuzzy match)
  const match = findServiceMatch(requestedTreatment, services);
  
  if (match) {
    const price = formatPrice(match.price, match.price_unit);
    const duration = match.duration ? ` (Duration: ${match.duration})` : '';
    
    return `${match.name} is priced at ${price}${duration}.

${match.description || 'Would you like to book this treatment?'}`;
  }
  
  // No exact match — list similar treatments
  const similar = findSimilarTreatments(requestedTreatment, services, 3);
  if (similar.length > 0) {
    const list = similar.map(s => `• ${s.name}: ${formatPrice(s.price, s.price_unit)}`).join('\n');
    return `I don't have exact pricing for "${requestedTreatment}". Here are our similar treatments:\n\n${list}\n\nWould you like details on any of these?`;
  }
  
  return `I'd be happy to help with pricing for ${requestedTreatment}. Let me connect you with our team for the most accurate quote. Would you like to book a consultation?`;
}

// ─── PRICING GENERAL ─────────────────────────────────────────────

function handlePricingGeneral({ clinicConfig }) {
  const services = getConfig(clinicConfig, 'services') || [];
  const name = clinicConfig.clinic_name || clinicConfig.name || 'our clinic';
  
  if (services.length === 0) {
    return `We offer a range of treatments at ${name}. Let me know what you're interested in and I'll give you the details!`;
  }
  
  // Conversational list — no bullet points
  const treatments = services.map(s => `${s.name} (${formatPrice(s.price, s.price_unit)})`).join(', ');
  
  return `Sure thing! Here's what we offer: ${treatments}. Prices are tailored to your needs so they may vary a bit. Want me to go into detail on any of these?`;
}

// ─── SERVICE INQUIRY ─────────────────────────────────────────────

function handleServiceInquiry({ clinicConfig, params }) {
  const requestedService = params?.treatment;
  const services = getConfig(clinicConfig, 'services') || [];
  
  if (!requestedService) {
    return handleServiceList({ clinicConfig });
  }
  
  const match = findServiceMatch(requestedService, services);
  
  if (match) {
    const price = formatPrice(match.price, match.price_unit);
    const duration = match.duration ? `\n⏱ Duration: ${match.duration}` : '';
    const downtime = match.downtime ? `\n🩹 Downtime: ${match.downtime}` : '';
    const { getTreatmentInfoButtons } = require('./whatsapp-interactive');
    
    return {
      text: `Yes, we offer ${match.name}!${duration}${downtime}\n💰 Price: ${price}\n\n${match.description || ''}`,
      whatsappInteractive: getTreatmentInfoButtons(match.name)
    };
  }
  
  return `I don't see ${requestedService} in our current treatment menu. Would you like me to share what treatments we do offer?`;
}

// ─── SERVICE LIST — CATEGORY FILTERING ────────────────────────────
// Instead of dumping 15 treatments as a wall of text, group by category
// and present as an interactive List Message (up to 10 categories).

function handleServiceList({ clinicConfig }) {
  const services = getConfig(clinicConfig, 'services') || [];
  
  if (services.length === 0) {
    return `We offer a range of aesthetic treatments. Let me know what you're interested in!`;
  }
  
  // Check if we have explicit service_categories config
  const serviceCategories = getConfig(clinicConfig, 'service_categories') || [];
  
  // Build category map from services
  const catMap = new Map();
  
  for (const s of services) {
    // Use explicit category if available
    let cat = s.category || null;
    
    // If no explicit category, try to infer from service name
    if (!cat) {
      const name = s.name.toLowerCase();
      if (name.includes('botox') || name.includes('filler') || name.includes('rejuran') || name.includes('profhilo') || name.includes('inject')) {
        cat = 'Injectables';
      } else if (name.includes('facial') || name.includes('peel') || name.includes('hydra') || name.includes('cleanse')) {
        cat = 'Facials';
      } else if (name.includes('laser') || name.includes('ipl') || name.includes('bbl') || name.includes('pigment')) {
        cat = 'Laser';
      } else if (name.includes('hifu') || name.includes('thread') || name.includes('lift') || name.includes('tighten') || name.includes('thermage') || name.includes('ultherapy')) {
        cat = 'Lifting & Tightening';
      } else if (name.includes('body') || name.includes('slim') || name.includes('sculpt') || name.includes('fat') || name.includes('ems')) {
        cat = 'Body';
      } else if (name.includes('skin') || name.includes('booster') || name.includes('pores') || name.includes('texture')) {
        cat = 'Skin';
      } else {
        cat = 'Other';
      }
    }
    
    if (!catMap.has(cat)) {
      catMap.set(cat, { id: cat, name: cat, count: 0, services: [] });
    }
    catMap.get(cat).count++;
    catMap.get(cat).services.push(s);
  }
  
  // Sort categories: put "Other" last
  let categories = Array.from(catMap.values());
  categories.sort((a, b) => {
    if (a.name === 'Other') return 1;
    if (b.name === 'Other') return -1;
    return a.name.localeCompare(b.name);
  });
  categories = categories.slice(0, 10);
  
  // If only one category ("Other"), just show the treatments directly
  if (categories.length === 1 && categories[0].name === 'Other') {
    const { getServiceListMessage } = require('./whatsapp-interactive');
    return {
      text: `We have ${services.length} treatments available. Here they are:`,
      whatsappInteractive: getServiceListMessage(services)
    };
  }
  
  // v2.1.10: pin the consultation quick-book row for chiro clinics here too —
  // this is the "What treatments do you offer" / Get Started→Services path,
  // which builds its own list separately from smart-router.showCategorySelection.
  // Local predicate (not imported) to avoid a circular require with smart-router.
  const industry = (getConfig(clinicConfig, 'industry') || '').toLowerCase();
  const consultEnabled = industry === 'chiropractic' || getConfig(clinicConfig, 'quick_book_consultation') === true;
  const consultService = consultEnabled
    ? (services.find(s => /consult/i.test(s.name || '') || /consult/i.test(s.category || '')) || null)
    : null;
  let shownCategories = categories;
  if (consultService && consultService.category && /consult/i.test(consultService.category)) {
    const catServices = services.filter(s => s.category === consultService.category);
    if (catServices.every(s => /consult/i.test(s.name || ''))) {
      shownCategories = categories.filter(c => c.name !== consultService.category);
    }
  }
  const { getCategoryListMessage } = require('./whatsapp-interactive');
  return {
    text: `We have ${services.length} treatments across ${shownCategories.length} categories. What are you looking for?`,
    whatsappInteractive: getCategoryListMessage(shownCategories, consultService)
  };
}

// ─── BOOKING REQUEST ──────────────────────────────────────────────

function handleBookingRequest({ clinicConfig, patientPhone, params, message }) {
  const name = clinicConfig.clinic_name || 'our clinic';
  
  // Check if they specified a treatment
  const services = getConfig(clinicConfig, 'services') || [];
  const treatmentMatch = extractTreatmentFromMessage(message);
  const matchedService = treatmentMatch ? findServiceMatch(treatmentMatch, services) : null;
  
  let response = `I'd be happy to help you book an appointment at ${name}!`;
  
  if (matchedService) {
    response += ` I see you're interested in ${matchedService.name}.`;
  }
  
  response += "\n\nTo check availability, I'll need a couple of details:\n• Preferred date (e.g., 'next Tuesday' or 'May 15')\n• Preferred time (e.g., '2pm' or 'morning')";
  if (!matchedService) {
    response += "\n• Treatment you're interested in";
  }
  
  if (clinicConfig.booking_require_phone && !patientPhone) {
    response += "\n• Your contact number";
  }
  
  response += `\n\nWhat date works for you?`;
  
  return response;
}

// ─── CANCEL REQUEST ──────────────────────────────────────────────

async function handleCancelRequest({ clinicConfig, patientPhone }) {
  if (!patientPhone) {
    return `I can help you cancel your appointment. Could you please share the phone number you used to book?`;
  }
  
  // Look up their booking
  // v2.5.8 (finding B2-1): engine configs carry the clinic UUID as `.id`
  // (loadClientConfig/DIRECT_BYPASS); `.client_id` is undefined and made the
  // lookup match nothing — patient cancel/reschedule/check always replied
  // "no upcoming appointments". Accept both shapes defensively.
  const clinicId = clinicConfig.client_id || clinicConfig.id;
  // v2.5.32: "upcoming" means FUTURE — this list showed Oct/Nov past-dated
  // rows to a patient on Nov 15 (Ash UVT: "5 upcoming bookings" that did
  // not exist). Filter them out at the query, not the wording.
  const todaySG = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const { data: appointments, error } = await supabase
    .from('appointments')
    .select('*')
    .eq('client_id', clinicId)
    .eq('customer_phone', patientPhone)
    .in('status', ['confirmed', 'pending'])
    .gte('appointment_date', todaySG)
    .order('appointment_date', { ascending: true })
    .limit(5);

  if (error || !appointments || appointments.length === 0) {
    return `I don't see any upcoming appointments for ${patientPhone}. Could you double-check the number, or would you like me to help you book a new appointment?`;
  }
  
  // v2.4.5: arm cancel_pending so the reply actually executes — previously
  // this asked "Reply YES to confirm" / "Reply with the number" with NO
  // state behind it, and the patient's answer vanished into the AI layer
  // (gap flagged in the v2.4.4 release). The bot-engine intercept resolves
  // cancel_pending deterministically: digit = pick from list, YES = confirm
  // a single-booking cancel.
  const { setState: setCancelState } = require('./conversation-state');
  const cancelLabel = (a) => `${a.service || 'Appointment'} - ${a.appointment_date} at ${String(a.appointment_time).slice(0, 5)}`;

  if (appointments.length === 1) {
    const appt = appointments[0];
    setCancelState(patientPhone, 'cancel_pending', { ids: [appt.id], label: [cancelLabel(appt)] });
    return `I found your appointment:\n📅 ${formatDate(appt.appointment_date)} at ${formatTime(appt.appointment_time)}\n💆 ${appt.service || 'Treatment'}\n\nWould you like me to cancel this appointment? (Reply YES to confirm)`;
  }

  // Multiple appointments
  setCancelState(patientPhone, 'cancel_pending', { ids: appointments.map(a => a.id), label: appointments.map(cancelLabel) });
  const list = appointments.map((a, i) => `${i + 1}. ${formatDate(a.appointment_date)} at ${formatTime(a.appointment_time)}, ${a.service || 'Treatment'}`).join('\n');
  return `I found multiple upcoming appointments:\n\n${list}\n\nWhich one would you like to cancel? (Reply with the number)`;
}

// ─── RESCHEDULE REQUEST ──────────────────────────────────────────

async function handleRescheduleRequest({ clinicConfig, patientPhone }) {
  if (!patientPhone) {
    return `I can help you reschedule. Could you please share the phone number you used to book?`;
  }

  const clinicId = clinicConfig.client_id || clinicConfig.id; // v2.5.8 (B2-1)
  // v2.5.32: future-only, same rule as the cancel list.
  const todaySG = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const { data: appointments, error } = await supabase
    .from('appointments')
    .select('*')
    .eq('client_id', clinicId)
    .eq('customer_phone', patientPhone)
    .in('status', ['confirmed', 'pending'])
    .gte('appointment_date', todaySG)
    .order('appointment_date', { ascending: true })
    .limit(5);
  
  if (error || !appointments || appointments.length === 0) {
    return `I don't see any upcoming appointments for ${patientPhone}. Would you like to book a new appointment?`;
  }
  
  if (appointments.length === 1) {
    const appt = appointments[0];
    return `I found your appointment:\n📅 ${formatDate(appt.appointment_date)} at ${formatTime(appt.appointment_time)}\n💆 ${appt.service || 'Treatment'}\n\nWhat date and time would you prefer instead?`;
  }
  
  const list = appointments.map((a, i) => `${i + 1}. ${formatDate(a.appointment_date)} at ${formatTime(a.appointment_time)}, ${a.service || 'Treatment'}`).join('\n');
  return `I found multiple appointments:\n\n${list}\n\nWhich one would you like to reschedule? (Reply with the number)`;
}

// ─── CHECK APPOINTMENT ───────────────────────────────────────────

async function handleCheckAppointment({ clinicConfig, patientPhone }) {
  if (!patientPhone) {
    return `I can check your appointment details. Could you please share the phone number you used to book?`;
  }

  const clinicId = clinicConfig.client_id || clinicConfig.id; // v2.5.8 (B2-1)
  // v2.5.32: future-only, same rule as the cancel list.
  const todaySG = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const { data: appointments, error } = await supabase
    .from('appointments')
    .select('*')
    .eq('client_id', clinicId)
    .eq('customer_phone', patientPhone)
    .in('status', ['confirmed', 'pending'])
    .gte('appointment_date', todaySG)
    .order('appointment_date', { ascending: true })
    .limit(5);
  
  if (error || !appointments || appointments.length === 0) {
    return `I don't see any upcoming appointments for ${patientPhone}. Would you like to book one?`;
  }
  
  const list = appointments.map(a => 
    `📅 ${formatDate(a.appointment_date)} at ${formatTime(a.appointment_time)}\n💆 ${a.service || 'Treatment'}\n📍 Status: ${a.status}${a.notes ? `\n📝 Notes: ${a.notes}` : ''}`
  ).join('\n\n');
  
  return `Here are your upcoming appointments:\n\n${list}`;
}

// ─── FAQ PREP ─────────────────────────────────────────────────────

function handleFaqPrep({ clinicConfig, params }) {
  const treatment = params?.treatment;
  const faqs = getConfig(clinicConfig, 'faqs') || {};
  
  // Check for treatment-specific prep
  if (treatment && faqs[`prep_${treatment.toLowerCase().replace(/\s+/g, '_')}`]) {
    return faqs[`prep_${treatment.toLowerCase().replace(/\s+/g, '_')}`];
  }
  
  // General prep FAQ
  if (faqs.prep_general) {
    return `${faqs.prep_general}\n\nWould you like treatment-specific preparation advice?`;
  }
  
  // Industry-aware default (v2.2.0): the aesthetic wording stays for
  // aesthetic clinics; everyone else gets logistics-only, zero clinical content.
  const industry = (getConfig(clinicConfig, 'industry') || '').toLowerCase();
  const isAes = industry === 'aesthetic' || industry === 'aesthetics';
  const prepDefault = isAes
    ? `Preparation varies by treatment. Generally:\n• Avoid alcohol 24 hours before\n• Come with clean skin (no makeup)\n• Inform us of any medications or allergies\n• Arrive 10-15 minutes early`
    : `Preparation varies by treatment. Generally:\n• Arrive 10-15 minutes early\n• Wear comfortable clothing\n• Bring any relevant medical reports or referral letters\n• Inform us of any medications or allergies`;
  return `${prepDefault}\n\n${treatment ? `Would you like specific preparation for ${treatment}?` : 'Would you like to know more about a specific treatment?'}`;
}

// ─── FAQ AFTERCARE ────────────────────────────────────────────────

function handleFaqAftercare({ clinicConfig, params }) {
  const treatment = params?.treatment;
  const faqs = getConfig(clinicConfig, 'faqs') || {};
  
  if (treatment && faqs[`aftercare_${treatment.toLowerCase().replace(/\s+/g, '_')}`]) {
    return faqs[`aftercare_${treatment.toLowerCase().replace(/\s+/g, '_')}`];
  }
  
  if (faqs.aftercare_general) {
    return `${faqs.aftercare_general}\n\nIs there anything specific about your recovery you'd like to know?`;
  }
  
  const industry = (getConfig(clinicConfig, 'industry') || '').toLowerCase();
  const isAes = industry === 'aesthetic' || industry === 'aesthetics';
  const aftercareDefault = isAes
    ? `General aftercare guidelines:\n• Avoid direct sun exposure for 48 hours\n• No strenuous exercise for 24 hours\n• Keep the area clean and moisturized\n• Follow any specific instructions from your doctor\n• Contact us if you notice any unusual reactions`
    : `General aftercare guidance:\n• Follow the instructions given at your appointment\n• Drink water and rest as advised by your practitioner\n• Contact us if anything feels unusual or concerning`;
  return `${aftercareDefault}\n\n${treatment ? `Would you like specific aftercare for ${treatment}?` : 'Do you have a specific treatment in mind?'}`;
}

// ─── LANGUAGE SWITCH ──────────────────────────────────────────────

function handleLanguageSwitch({ clinicConfig, params }) {
  const language = params?.language || 'Chinese';
  
  const responses = {
    chinese: `我可以尝试用中文和您沟通，但我最擅长的是英文。请问您需要什么帮助？\n\n(I can try to communicate in Chinese, but I work best in English. How can I help you?)`,
    mandarin: `我可以尝试用中文和您沟通，但我最擅长的是英文。请问您需要什么帮助？`,
    malay: `Saya boleh cuba berkomunikasi dalam Bahasa Melayu, tetapi saya lebih mahir dalam Bahasa Inggeris. Bagaimana saya boleh membantu?`,
    tamil: `நான் தமிழில் தொடர்புகொள்ள முயற்சிக்கிறேன், ஆனால் எனக்கு ஆங்கிலத்தில் சிறந்தது. நான் எவ்வாறு உதவ முடியும்?`,
  };
  
  return responses[language.toLowerCase()] || `I understand you'd prefer ${language}. I'll do my best to assist you. How can I help?`;
}

// ─── HUMAN HANDOFF ────────────────────────────────────────────────

function handleHumanHandoff({ clinicConfig }) {
  const phone = clinicConfig.phone || clinicConfig.whatsapp_number;
  
  let response = `I understand you'd like to speak with our team directly.`;
  
  if (phone) {
    response += `\n\nYou can reach us at:\n📞 ${phone}`;
  }
  
  if (clinicConfig.whatsapp_number) {
    response += `\n💬 WhatsApp: ${clinicConfig.whatsapp_number}`;
  }
  
  response += `\n\nOur staff will be happy to assist you during operating hours. Is there anything else I can help with in the meantime?`;
  
  return response;
}

// ─── WAITLIST REQUEST ─────────────────────────────────────────────

function handleWaitlistRequest({ clinicConfig, patientPhone }) {
  const name = clinicConfig.clinic_name || 'our clinic';
  
  return `I'll add you to our waitlist! When a slot becomes available, we'll notify you immediately.\n\nTo proceed, I just need:\n• Your preferred date(s)\n• Treatment you're interested in\n• Best time range\n\nWhat dates work for you?`;
}

// ─── UTILITY FUNCTIONS ────────────────────────────────────────────

function findServiceMatch(query, services) {
  if (!services || services.length === 0) return null;
  
  const normalizedQuery = query.toLowerCase().trim();
  
  // Reject single-character or very short queries (prevents "b" matching)
  if (normalizedQuery.length < 3) return null;
  
  // Exact match
  let match = services.find(s => s.name.toLowerCase() === normalizedQuery);
  if (match) return match;
  
  // Contains match (query inside service name)
  match = services.find(s => s.name.toLowerCase().includes(normalizedQuery));
  if (match) return match;
  
  // Reverse contains (service name inside query)
  match = services.find(s => normalizedQuery.includes(s.name.toLowerCase()));
  if (match) return match;
  
  // Word-level partial match (each word of query vs each word of service name)
  const queryWords = normalizedQuery.split(/\s+/).filter(w => w.length >= 3);
  match = services.find(s => {
    const serviceWords = s.name.toLowerCase().split(/\s+/);
    return queryWords.some(qw => serviceWords.some(sw => sw === qw || (sw.includes(qw) && qw.length >= 4)));
  });
  if (match) return match;
  
  // Typo tolerance: 4-char prefix match (e.g. "botoz" → "botox" both start with "boto")
  if (normalizedQuery.length >= 4) {
    const prefix = normalizedQuery.substring(0, 4);
    match = services.find(s => s.name.toLowerCase().startsWith(prefix));
    if (match) return match;
  }
  
  return null;
}

function findSimilarTreatments(query, services, limit = 3) {
  if (!services || services.length === 0) return [];
  
  const normalizedQuery = query.toLowerCase();
  
  return services
    .map(s => ({
      ...s,
      score: similarityScore(normalizedQuery, s.name.toLowerCase())
    }))
    .filter(s => s.score > 0.1)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function similarityScore(a, b) {
  // Simple word overlap score
  const wordsA = new Set(a.split(/\s+/));
  const wordsB = b.split(/\s+/);
  const overlap = wordsB.filter(w => wordsA.has(w)).length;
  return overlap / Math.max(wordsA.size, wordsB.size);
}

function formatPrice(price, unit) {
  if (!price) return 'Price on request';
  const unitStr = unit ? `/${unit}` : '';
  // Strip any existing $ so stored prices render the same whether they
  // were saved as "380" or "$380" / "$50-$100" — never "$$380"
  const p = String(price).replace(/^\$+/, '');
  return `$${p}${unitStr}`;
}

function formatDate(dateStr) {
  if (!dateStr) return 'TBD';
  // v2.5.44 (Ash UVT, 17 Dec): delegate to the shared display helper — the
  // local one dropped the year ("Fri, 18 Dec" instead of "Fri, 18 Dec 2026").
  // Non-ISO input passes through unchanged, so 'TBD'-style values are safe.
  return require('../utils/date-helpers').formatDateStrDisplay(dateStr);
}

function formatTime(timeStr) {
  if (!timeStr) return 'TBD';
  // v2.5.44: was a raw passthrough, rendering "16:00:00" straight to patients
  // in the cancel/reschedule "I found your appointment" texts.
  return require('../utils/date-helpers').normalizeTimeStr(timeStr);
}

function getTopTreatments(clinicConfig, count) {
  const services = getConfig(clinicConfig, 'services') || [];
  if (services.length === 0) return '';
  
  return services.slice(0, count).map(s => s.name).join(', ');
}

function groupServicesByCategory(services, categories) {
  const grouped = {};
  
  for (const cat of categories) {
    grouped[cat.name] = services.filter(s => s.category === cat.id || s.category === cat.name);
  }
  
  // Add "Others" for uncategorized
  const uncategorized = services.filter(s => !s.category);
  if (uncategorized.length > 0) {
    grouped['Others'] = uncategorized;
  }
  
  return grouped;
}

function extractTreatmentFromMessage(message) {
  const commonTreatments = [
    'botox', 'filler', 'facial', 'laser', 'hifu', 'thermage',
    'ultherapy', 'thread lift', 'microneedling', 'peel', 'hydrafacial',
    'pdo thread', 'rejuran', 'profhilo', 'bbl', 'ipl',
    'coolsculpting', 'emsculpt', 'thermage flx', 'ultraformer',
    'skin booster', 'dermal filler', 'lip filler', 'nose filler',
    ' jaw reduction', 'face slimming', 'double chin',
  ];
  
  const normalized = message.toLowerCase();
  for (const treatment of commonTreatments) {
    if (normalized.includes(treatment)) return treatment;
  }
  return null;
}

module.exports = { executeHandler };
