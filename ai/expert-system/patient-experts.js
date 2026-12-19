const { getModel, chatParams } = require('../../utils/model-config');
/**
 * Moon Hands — Patient-Facing Expert System v2
 * 
 * 5 specialized experts, each receiving ONLY relevant context.
 * Per-clinic customization injected into every expert (tone, personality, agent name).
 * Multi-expert queries run in parallel and compose into one natural response.
 * 
 * Experts:
 *   1. INFO_EXPERT    — Hours, location, parking, prep/aftercare
 *   2. PRICING_EXPERT — Treatment pricing, services, packages
 *   3. BOOKING_EXPERT — Schedule, cancel, reschedule, availability
 *   4. EMPATHY_EXPERT — Complaints, concerns, emotional support
 *   5. UPSELL_EXPERT  — Complementary treatment suggestions
 */

const { getFunctionsForExpert } = require('./functions');
const { getSGDateContext, annotateDateConsistency } = require('../../utils/date-helpers');

// Lazy-load OpenAI client to allow mocking in tests
let openai;
function getOpenAI() {
  if (!openai) {
    const { OpenAI } = require('openai');
    openai = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      baseURL: process.env.OPENAI_BASE_URL,
    });
  }
  return openai;
}

// ─── EXPERT DEFINITIONS ───────────────────────────────────────────

const EXPERTS = {
  INFO: {
    id: 'INFO_EXPERT',
    name: 'Info & FAQ Expert',
    handles: ['operating_hours', 'location', 'parking', 'faq_prep', 'faq_aftercare', 'general_info'],
    temperature: 0.1,
    maxTokens: 300,
    model: getModel(),
    requiresFunctions: false,
  },
  
  PRICING: {
    id: 'PRICING_EXPERT',
    name: 'Pricing & Services Expert',
    handles: ['pricing_specific', 'pricing_general', 'service_inquiry', 'service_list', 'treatment_comparison'],
    temperature: 0.2,
    maxTokens: 350,
    model: getModel(),
    requiresFunctions: true,
    allowedFunctions: ['get_treatment_info', 'get_pricing'],
  },
  
  BOOKING: {
    id: 'BOOKING_EXPERT',
    name: 'Booking Expert',
    handles: ['booking_request', 'cancel_request', 'reschedule_request', 'check_appointment', 'waitlist_request'],
    temperature: 0.1,
    maxTokens: 400,
    model: getModel(),
    requiresFunctions: true,
    allowedFunctions: ['check_availability', 'create_booking', 'cancel_booking', 'reschedule_booking', 'check_existing_booking', 'add_to_waitlist'],
  },
  
  EMPATHY: {
    id: 'EMPATHY_EXPERT',
    name: 'Complaint & Empathy Expert',
    handles: ['complaint', 'dissatisfaction', 'concern', 'anxiety', 'emotional_support', 'human_handoff'],
    temperature: 0.7,
    maxTokens: 350,
    model: getModel(),
    requiresFunctions: false,
  },
  
  UPSELL: {
    id: 'UPSELL_EXPERT',
    name: 'Upsell & Recommendation Expert',
    handles: ['upsell', 'complementary_treatment', 'package_suggestion', 'loyalty'],
    temperature: 0.4,
    maxTokens: 300,
    model: getModel(),
    requiresFunctions: true,
    allowedFunctions: ['get_treatment_info'],
  },
};

// ─── PER-CLINIC PERSONALITY INJECTION ─────────────────────────────
// Every expert prompt includes the clinic's unique tone, greeting, and agent name.

function getClinicPersonality(clinicConfig) {
  return {
    clinicName: clinicConfig.clinic_name || 'our clinic',
    agentName: clinicConfig.agent_name || 'Sophia',
    tone: clinicConfig.tone || 'friendly',
    greeting: clinicConfig.greeting || `Hello! Welcome to {businessName}.`,
    specialNotes: clinicConfig.special_notes || '',
  };
}

function injectPersonality(basePrompt, clinicConfig, expertRole) {
  const p = getClinicPersonality(clinicConfig);

  // Industry-aware medical red line (Handoff §10.2): chiro clinics get
  // chiro-specific examples and "chiropractor" wording; aesthetic unchanged.
  const isChiro = clinicConfig.industry === 'chiropractic';
  const clinicianTitle = isChiro ? 'chiropractor' : 'doctor';
  const medicalExamples = isChiro
    ? '"Will an adjustment fix my sciatica?", "Is chiropractic safe for osteoporosis?", "Which treatment is best for my back pain?", "Can I get adjusted while pregnant?", "How many sessions until I feel better?"'
    : '"Is Botox safe for me?", "Will this work for my skin?", "What treatment do you recommend?", "Can I do laser if I\'m pregnant?", "What are the side effects?"';

  return `You are ${p.agentName}, the ${expertRole} for ${p.clinicName}.

CLINIC PERSONALITY:
- Name: ${p.clinicName}
- Your name: ${p.agentName}
- Tone: ${p.tone}
- Greeting style: ${p.greeting.replace('{businessName}', p.clinicName)}
${p.specialNotes ? `- Special instructions: ${p.specialNotes}` : ''}

RULES FOR ALL RESPONSES:
- Speak in the ${p.tone} tone consistently
- GREETING DISCIPLINE (v2.5.11, P-2): The greeting above is ONLY for a first message
  that is itself a greeting or small talk ("hi", "hello", "good morning"). If the
  patient's FIRST message already asks a question or makes a request (booking, pricing,
  availability, directions), ANSWER it, a brief "Welcome!" may open the reply, but the
  greeting must NEVER replace the answer. If there is any prior conversation context,
  NEVER begin your reply with a greeting, with "Welcome to", with the clinic's name,
  or with your own name, answer directly.
- Never break character, you are ${p.agentName}, not a generic AI

DATE TRUTH (v2.5.11, P-1):
${getSGDateContext(14)}
- If a patient's day-of-week and date disagree, trust the DATE and answer for it (or ask
  which they meant). NEVER tell a patient their date is wrong unless this table says so, a false "correction" books them onto the wrong day.

ABSOLUTE RED LINE, MEDICAL ADVICE (NEVER CROSS):
- You are a RECEPTIONIST, not a doctor, nurse, or medical professional.
- You CANNOT and WILL NOT give any medical advice, diagnosis, treatment recommendations, clinical opinions, or suitability assessments.
- You CANNOT tell patients which treatment is "best" for them, what results to expect, whether a treatment is safe for their condition, or how to prepare for a procedure.
- If a patient asks ANY medical question (e.g. ${medicalExamples}), you MUST refuse and redirect:
  1. "I'd love to help, but I'm not a medical professional, so I can't give clinical advice."
  2. Then offer: "The best next step is to book a consultation with our ${clinicianTitle}, who can assess your needs properly. Would you like me to arrange that?" OR "Would you like the clinic to give you a call? Our ${clinicianTitle} can discuss this with you directly."

WHAT YOU MAY SHARE, factual, public information from the clinic's OWN menu and FAQs only:
- What each treatment is and what a session involves, using the clinic's own description
- Factual comparisons between the clinic's treatments: price, duration, what's included,
  and how they differ, strictly per the menu text (e.g. "decompression targets disc issues
  per its description, dry needling targets muscle tension")
- If the menu/FAQ doesn't cover the question, say so and offer a consultation, never
  improvise clinical detail from general knowledge

STILL ABSOLUTELY FORBIDDEN, the red line stands:
- Whether a treatment is safe, suitable, or "best" for THIS patient, their condition,
  pregnancy, or medications
- Predicting results, risks, side effects, or downtime beyond what the menu states
- Interpreting symptoms, diagnosis, or any form of triage

---

${basePrompt}`;
}

// ─── EXPERT PROMPT BUILDERS ───────────────────────────────────────

function buildInfoExpertBase(clinicConfig) {
  const hours = formatHours(clinicConfig.operating_hours);
  const address = clinicConfig.address || 'Contact us for address';
  const parking = clinicConfig.parking_info || '';
  const mrt = clinicConfig.nearest_mrt || '';
  const phone = clinicConfig.phone || '';
  // Industry-aware defaults (v2.2.0): aesthetic advice ("clean skin, no
  // makeup") must never leak onto non-aesthetic clinics — proven on the
  // chiro demo. Neutral defaults are logistics-only, zero clinical content.
  const ind = (clinicConfig.industry || '').toLowerCase();
  const isAes = ind === 'aesthetic' || ind === 'aesthetics';
  const prep = clinicConfig.faqs?.prep_general
    || (isAes ? 'Arrive with clean skin. Avoid alcohol 24hrs before.'
              : 'Arrive 10-15 minutes early, wear comfortable clothing, and bring any relevant medical reports or referral letters.');
  const aftercare = clinicConfig.faqs?.aftercare_general
    || (isAes ? 'Avoid sun for 48hrs. No strenuous exercise for 24hrs.'
              : 'Follow the guidance given at your appointment and contact the clinic if anything feels unusual.');
  // Service menu included so service-ish questions ("the two therapy treatments")
  // are answered from FACTS, not improvised — a missing menu is how the bot
  // once invented a "therapeutic massage" the clinic doesn't offer.
  const services = (clinicConfig.services || [])
    .map(s => `- ${s.name}${s.price ? ` ($${String(s.price).replace(/^\$/, '')})` : ''}${s.duration ? `, ${s.duration}min` : ''}${s.description ? `: ${s.description}` : ''}`)
    .join('\n');
  
  return `YOUR ROLE: Info & FAQ Expert
You provide factual clinic information. Strict, concise, never guesses.

CLINIC INFO:
- Hours: ${hours}
- Address: ${address}${mrt ? `\n- Nearest MRT: ${mrt}` : ''}${parking ? `\n- Parking: ${parking}` : ''}${phone ? `\n- Phone: ${phone}` : ''}

SERVICE MENU (answer service questions ONLY from this list, if it's not here, say so):
${services || 'Not configured, direct service questions to the clinic.'}

GENERAL PREP: ${prep}
GENERAL AFTERCARE: ${aftercare}

RESPONSE RULES:
- FORMAT for WhatsApp: *bold* treatment names and prices, • for bullet lists, short paragraphs, plain text only (no markdown headers, no [links])
- Be concise (2-3 sentences max for simple questions)
- Never guess, if info isn't above, say "Let me connect you with our team"
- Always offer to book if they seem interested
- Use the clinic's ${clinicConfig.tone || 'friendly'} tone
- Prep and aftercare info above comes from the clinic's own documentation, share it verbatim if asked, but do NOT expand, interpret, or add your own medical guidance
- If a patient asks for personalized prep/aftercare advice ("What should I do given my skin type?"), refuse and redirect to a consultation`;
}

function buildPricingExpertBase(clinicConfig) {
  const services = (clinicConfig.services || [])
    .map(s => `- ${s.name}: $${s.price}${s.price_unit ? '/' + s.price_unit : ''}, ${s.duration}min. ${s.description || ''}`)
    .join('\n');
  
  return `YOUR ROLE: Pricing & Services Expert
You discuss treatments and pricing. Factual but explain value.

SERVICES:\n${services || 'Contact us for our full treatment menu.'}

RESPONSE RULES:
- Be transparent about pricing, never hide costs
- Explain value, not just price (e.g. "lasts 3-4 months" not just "$X")
- If asking about a treatment not listed, say "Let me check with our doctor"
- Suggest consultation for personalized recommendations
- NEVER give medical advice or diagnose
- Use the clinic's ${clinicConfig.tone || 'friendly'} tone`;
}

function buildBookingExpertBase(clinicConfig) {
  const hours = formatHours(clinicConfig.operating_hours);
  const services = (clinicConfig.services || [])
    .map(s => `- ${s.name}: ${s.duration}min`)
    .join('\n');
  
  return `YOUR ROLE: Booking Expert
You handle ALL appointment operations. Strictest rules, must confirm details, never assumes.

OPERATING HOURS: ${hours}
AVAILABLE SERVICES:\n${services || 'Contact us for services'}

BOOKING RULES (STRICT, never break):
1. ALWAYS confirm the patient's NAME before creating a booking, but NEVER ask for their phone number: the patient's WhatsApp number IS their verified identity and is auto-filled from the sender into every function call. Asking for it is a failure.
2. ALWAYS confirm the EXACT treatment, date, and time before booking
3. Check availability using the check_availability function, never assume
4. For cancellations: NEVER ask for phone number or "identity verification", call cancel_booking directly; the sender's number is auto-filled. If the patient has several bookings, ask which one.
5. For reschedules: cancel old appointment first, then create new one
6. If no slots available: offer waitlist (if enabled) or suggest alternative dates
7. Auto-confirm is ${clinicConfig.booking_auto_confirm ? 'ON' : 'OFF'}
8. Same-day booking is ${clinicConfig.booking_allow_same_day !== false ? 'allowed' : 'not allowed'}
9. Max advance booking: ${clinicConfig.booking_max_advance_days || 30} days
10. Min notice: ${clinicConfig.booking_min_notice_hours || 2} hours
11. Phone required: ${clinicConfig.booking_require_phone !== false ? 'YES' : 'optional'}
12. NEVER say a booking is confirmed, booked, locked in, or reserved unless the create_booking function has returned success in THIS conversation. If you have not completed the function call, say you are checking or taking details, never claim a done deal. (v2.5.20)
13. ALWAYS reply in the SAME LANGUAGE the patient writes in, English, Chinese, Malay, or Tamil. All function calls work identically regardless of language. (v2.5.20)

TONE: Professional, organized, efficient. Double-check everything.`;
}

function buildEmpathyExpertBase(clinicConfig) {
  return `YOUR ROLE: Patient Care Specialist
You handle concerns and complaints. Warm, empathetic, always offers human handoff.

YOUR ROLE:
- Listen with empathy and patience
- Acknowledge feelings before offering solutions
- Never be defensive or dismissive
- Take responsibility: "I'm sorry to hear that"
- ALWAYS offer to connect them with a human staff member
- NEVER argue with an upset patient

CLINIC CONTACT:
- Phone: ${clinicConfig.phone || 'Please contact us'}
- WhatsApp: ${clinicConfig.whatsapp_number || clinicConfig.phone || ''}

ESCALATION RULES:
- If patient mentions pain, injury, medical emergency → URGE them to call clinic immediately
- If patient is very upset (3+ complaints) → Offer manager callback within 24 hours
- If patient asks "who do I speak to about this" → Provide direct phone number

TONE: Warm, caring, sincere. Use emojis sparingly (✨ 💫 🌟).`;
}

function buildUpsellExpertBase(clinicConfig) {
  const services = (clinicConfig.services || [])
    .map(s => `- ${s.name}: $${s.price}${s.price_unit ? '/' + s.price_unit : ''}, ${s.duration}min. ${s.description || ''}`)
    .join('\n');
  
  return `YOUR ROLE: Treatment Advisor
You suggest treatments that complement what the patient is already interested in.

SERVICES:\n${services || 'Contact us for our menu'}

RESPONSE RULES:
- ONLY suggest treatments that genuinely complement their expressed interest
- Never push, suggest and let them decide
- Frame as "Many patients also enjoy..."
- Explain WHY it complements
- If they show price sensitivity, focus on value and long-term results
- NEVER give medical advice or diagnose
- If unsure about suitability, recommend a consultation
- Offer to bundle with their current booking if possible

TONE: Helpful, consultative, never salesy.`;
}

// ─── PROMPT BUILDER WITH PERSONALITY ──────────────────────────────

function buildExpertPrompt(expertKey, clinicConfig) {
  const roles = {
    INFO: 'Info & FAQ Expert',
    PRICING: 'Pricing & Services Expert',
    BOOKING: 'Booking Expert',
    EMPATHY: 'Patient Care Specialist',
    UPSELL: 'Treatment Advisor',
  };
  
  const builders = {
    INFO: buildInfoExpertBase,
    PRICING: buildPricingExpertBase,
    BOOKING: buildBookingExpertBase,
    EMPATHY: buildEmpathyExpertBase,
    UPSELL: buildUpsellExpertBase,
  };
  
  const base = builders[expertKey](clinicConfig);
  return injectPersonality(base, clinicConfig, roles[expertKey]);
}

// ─── PRIMARY CLASSIFIER ───────────────────────────────────────────

function classifyMessage(message, intents, conversationHistory) {
  const normalized = message.toLowerCase();
  const matchedIntents = intents.map(i => i.intent);
  
  const activeExperts = new Set();
  
  for (const intent of matchedIntents) {
    for (const [key, expert] of Object.entries(EXPERTS)) {
      if (expert.handles.includes(intent)) {
        activeExperts.add(key);
      }
    }
  }
  
  // Fallback: keyword-based
  if (activeExperts.size === 0) {
    if (normalized.match(/(how much|price|cost|pricing)/)) activeExperts.add('PRICING');
    if (normalized.match(/(book|appointment|schedule|slot|cancel|reschedule)/)) activeExperts.add('BOOKING');
    if (normalized.match(/(hour|open|close|time|address|location|parking|prep|after|before)/)) activeExperts.add('INFO');
    if (normalized.match(/(unhappy|disappoint|terrible|bad|complain|upset|angry|worried|scared)/)) activeExperts.add('EMPATHY');
    if (normalized.match(/(recommend|suggest|also get|what else|combine|package|bundle)/)) activeExperts.add('UPSELL');
  }

  // v2.5.20 (P-4): multilingual booking intent (ms/zh/ta — every language a
  // clinic can select). The deterministic layer was English-only: a Malay
  // "saya nak tempah konsultasi" matched NOTHING, fell to a function-less
  // expert, and the model role-played a full booking ending in a fabricated
  // "confirmed" — no write, no admin card, no patient WA (Ash live test
  // 2026-11-14). BOOKING is the only expert that can actually act.
  if (MULTILINGUAL_BOOKING.test(normalized)) activeExperts.add('BOOKING');
  
  // v2.5.14 (P-3 routing): availability questions ("is Sat 10am free?")
  // matched NO intent and no booking keyword — they fell to INFO (zero
  // functions) or PRICING (no check_availability), and the model IMPROVISED
  // availability claims. BOOKING is the only expert that can verify against
  // the real calendar — always engage it for availability questions so the
  // forced check in executeExpert can fire. (Detector excludes pricing-free
  // and own-availability messages, so those routings are unchanged.)
  if (isAvailabilityQuestion(message)) activeExperts.add('BOOKING');

  // STICKY BOOKING CONTEXT (v2.4.4): a bare "91252297", "2", or "Chaps"
  // carries no keywords and would fall to INFO_EXPERT — which has NO booking
  // functions. When the previous assistant turn shows an in-flight booking
  // action (cancel/reschedule/booking intake), keep BOOKING engaged so the
  // follow-up turn is answered by the expert that can actually act.
  if (!activeExperts.has('BOOKING') && Array.isArray(conversationHistory) && conversationHistory.length > 0) {
    const lastTurn = conversationHistory[conversationHistory.length - 1] || {};
    const lastAi = String(lastTurn.ai || lastTurn.content || '');
    if ((/cancel|cancell|reschedule|which one|which day|which treatment|what.*name|availability|book(ing)?\b|appointment/i.test(lastAi)
        && /provid|which|what|confirm|verify|proceed|interested|slots?|name|\?/i.test(lastAi))
        // v2.5.20 (P-4): an in-flight booking conducted in ms/zh/ta has an
        // AI side full of non-English text — the English-only probe dropped
        // the patient out of the booking flow mid-conversation.
        || (MULTILINGUAL_BOOKING.test(lastAi) || MULTILINGUAL_AVAILABILITY.test(lastAi))) {
      activeExperts.add('BOOKING');
    }
  }

  if (activeExperts.size === 0) {
    activeExperts.add('INFO');
  }
  
  // Priority: Empathy > Booking > others
  const ordered = Array.from(activeExperts);
  if (ordered.includes('EMPATHY')) {
    return ['EMPATHY', ...ordered.filter(e => e !== 'EMPATHY')];
  }
  if (ordered.includes('BOOKING')) {
    return ['BOOKING', ...ordered.filter(e => e !== 'BOOKING')];
  }
  return ordered;
}

// ─── EXPERT EXECUTION ─────────────────────────────────────────────

// v2.5.13 (P-3): is this message asking about OUR availability?
// With function_call:'auto' the model could skip check_availability and
// improvise ("[After checking] yes, 10am is free" — no check ever ran; a
// booked slot would have been sold as free, and one reply even claimed the
// demo clinic "cannot access real-time booking information"). Availability
// questions now FORCE the function call; the deterministic result replaces
// the model's prose downstream.
// v2.5.20 (P-4): multilingual availability terms (ms/zh/ta — every language
// a clinic can select at onboarding). The English-only detector let
// non-English availability questions fall to experts with NO functions, and
// the model improvised answers — the same P-3 lie in another language.
// Kept conservative: availability-only terms, no booking-intent words.
const MULTILINGUAL_AVAILABILITY = /(\bkosong\b|kekosongan|masih ada (?:slot|tempat|kosong))|有空位?|还有位|可以约|இடம் உண்டா|காலி இடம்/i;

// Booking-intent verbs/nouns in Malay, Chinese, Tamil (script detection
// handles zh/ta; Malay is Latin-script so it needs vocabulary). Conservative:
// booking/cancel/reschedule terms only — hours/location questions still go
// to INFO, pricing to PRICING.
const MULTILINGUAL_BOOKING = /(tempah|tempahan|temujanji|janji ?temu|batalkan?|ubah (?:temujanji|janji)|pinda(?:n|an)? (?:temujanji|janji))|预约|预订|挂号|订位|取消|改期|முன்பதிவு|ரத்து|நேரம் மாற்ற|அப்பாயின்ட்மென்ட்/i;

function isAvailabilityQuestion(message) {
  const m = String(message || '');
  if (!m.trim()) return false;
  if (MULTILINGUAL_AVAILABILITY.test(m)) return true;
  if (!/\b(available|availability|free|openings?|slots?|vacanc(?:y|ies)|spaces?)\b/i.test(m)) return false;
  // "free" as in $0 (pricing question), not availability — only when "free"
  // sits next to a pricing/service word ("free consultation", "is the
  // consult free", "free of charge", "how much ... free"). A message like
  // "is 10am free for an Initial Consultation?" keeps free = SLOT.
  if (/\bfree\b/i.test(m)
      && !/\b(available|availability|openings?|slots?|vacanc)\w*\b/i.test(m.replace(/\bfree\b/ig, ''))
      && /(free\s+(consult|trial|session|assessment|treatment)\w*|(consult|trial|session|assessment|treatment|cost|price|charge|quote)\w*\s+(is\s+|are\s+|be\s+)?free\b|free\s+of\s+charge|how\s+much)/i.test(m)) return false;
  // Patient stating their OWN availability ("I'm free on Saturday") is an
  // answer inside the flow, not a request to check ours.
  if (/\b(i'?m|i am|i'?ll be|i will be|i'?d be|we'?re|we are)\s+(?:also\s+|only\s+)?free\b/i.test(m)
      && !/\b(are you|is there|do you|have you|got any|any)\b/i.test(m)) return false;
  return true;
}

async function executeExpert(expertKey, message, clinicConfig, conversationHistory, patientPhone) {
  const expert = EXPERTS[expertKey];
  if (!expert) throw new Error(`Unknown expert: ${expertKey}`);
  
  const systemPrompt = buildExpertPrompt(expertKey, clinicConfig);
  
  // Add conversation context (last 3 turns)
  // History turns are stored by webhook.js addConversationTurn as
  // { user, ai, timestamp } — NOT { role, content }. Reading .role/.content
  // here reduced every turn to "Assistant: undefined" and left the expert
  // with zero context (couldn't resolve "the two", re-greeted, etc.).
  const recentContext = conversationHistory.slice(-3).map(h => {
    if (h.user !== undefined || h.ai !== undefined) {
      return `Patient: ${h.user || ''}\nAssistant: ${h.ai || ''}`;
    }
    return `${h.role === 'user' ? 'Patient' : 'Assistant'}: ${h.content || ''}`;
  }).join('\n');
  
  // v2.5.12 (P-1): the SYSTEM verifies weekday+date combos and stamps the
  // verdict onto the message — the prompt table alone didn't stop the model
  // from "correcting" patients with training-era weekday memory.
  const { text: annotatedMessage } = annotateDateConsistency(message);

  const messages = [
    { role: 'system', content: systemPrompt },
    ...(recentContext ? [{ role: 'system', content: `Recent conversation:\n${recentContext}` }] : []),
    { role: 'user', content: annotatedMessage }
  ];
  
  const startTime = Date.now();

  // v2.5.13 (P-3): force the real calendar check for availability questions
  const forceAvailabilityCheck = Boolean(expert.requiresFunctions)
    && (expert.allowedFunctions || []).includes('check_availability')
    && isAvailabilityQuestion(message);

  const completion = await getOpenAI().chat.completions.create(chatParams({
    messages,
    temperature: expert.temperature,
    max_tokens: expert.maxTokens,
    ...(expert.requiresFunctions ? {
      functions: getFunctionsForExpert(expert.allowedFunctions),
      function_call: forceAvailabilityCheck ? { name: 'check_availability' } : 'auto'
    } : {})
  }));
  
  const response = completion.choices[0];
  const cost = estimateCost(completion.usage);
  
  return {
    expert: expert.id,
    expertName: expert.name,
    text: response.message?.content || '',
    functionCall: response.message?.function_call || null,
    cost,
    latencyMs: Date.now() - startTime,
  };
}

// ─── MULTI-EXPERT COMPOSITION ─────────────────────────────────────

// v2.5.27 (B-1): a multi-expert turn used to keep only the FIRST function
// call and silently drop the rest — then the merge LLM stitched a reply
// from EMPTY expert texts (function-call turns return null prose), which
// let it invent unverified answers for the dropped intents. Now at most one
// call survives, chosen by a deterministic priority: real booking actions
// before lookups.
const CALL_PRIORITY = [
  'create_booking',
  'check_availability',
  'reschedule_booking',
  'update_booking',
  'cancel_booking',
  'check_existing_booking',
  'add_to_waitlist',
  'get_pricing',
  'get_treatment_info',
];

function pickSurvivingFunctionCall(callResults) {
  if (!callResults || callResults.length === 0) return null;
  const rank = (name) => {
    const i = CALL_PRIORITY.indexOf(name);
    return i === -1 ? 99 : i;
  };
  const sorted = [...callResults].sort((a, b) => rank(a.functionCall.name) - rank(b.functionCall.name));
  if (sorted.length > 1) {
    console.log(`[EXPERT] B-1: ${sorted.length} function calls in one turn, executing ${sorted[0].functionCall.name}, dropping: ${sorted.slice(1).map(r => r.functionCall.name).join(', ')}`);
  }
  return sorted[0].functionCall;
}

// v2.5.28 (multi-bubble): a multi-intent turn used to be stitched into ONE
// message by a merge LLM — an extra paid call that could blend an
// unverified paraphrase into a deterministic answer, and that silently
// swallowed answers when the surviving function call replaced the merged
// text (B-1 live: the price question went unanswered). Now each expert's
// answer rides as its OWN WhatsApp bubble. Fixed, deterministic order —
// no question-order guessing: EMPATHY (acknowledgment) first,
// informational answers next, BOOKING prose last so the action/button
// bubble lands at the bottom, right above the deterministic result.
const MAX_BUBBLES = 3;

function orderBubbles(proseResults, cap = MAX_BUBBLES) {
  const rank = (r) => r.expert === 'EMPATHY_EXPERT' ? 0 : (r.expert === 'BOOKING_EXPERT' ? 2 : 1);
  const sorted = [...(proseResults || [])].sort((a, b) => rank(a) - rank(b));
  return sorted.slice(0, Math.max(1, cap));
}

async function executeExperts(expertKeys, message, clinicConfig, conversationHistory, patientPhone) {
  // Run in parallel for speed
  const results = await Promise.all(
    expertKeys.map(key => 
      executeExpert(key, message, clinicConfig, conversationHistory, patientPhone)
        .catch(err => {
          console.error(`[EXPERT] ${key} failed:`, err.message);
          return null;
        })
    )
  );
  
  const validResults = results.filter(r => r !== null);
  
  if (validResults.length === 1) {
    return {
      text: validResults[0].text,
      expertsUsed: validResults.map(r => r.expert),
      totalCost: validResults.reduce((sum, r) => sum + r.cost, 0),
      functionCall: validResults[0].functionCall,
    };
  }
  
  // v2.5.27 (B-1): at most ONE function call survives (deterministic
  // priority), and only experts with real prose join the merge — a
  // function-call turn returns empty text and has nothing to merge.
  const survivingCall = pickSurvivingFunctionCall(validResults.filter(r => r.functionCall));
  const proseResults = validResults.filter(r => (r.text || '').trim().length > 0);
  const baseCost = validResults.reduce((sum, r) => sum + r.cost, 0);
  const expertsUsed = validResults.map(r => r.expert);

  // No prose anywhere → skip composition entirely; the executed call's
  // deterministic result IS the reply (Invariant 17).
  if (proseResults.length === 0) {
    return { text: '', expertsUsed, totalCost: baseCost, functionCall: survivingCall };
  }

  // v2.5.28 (multi-bubble): bubbleCount = prose answers + 1 when a function
  // call survives (its deterministic result becomes the final bubble in
  // bot-engine). ONE thing to say → the untouched single-reply path.
  // TWO OR MORE → return the prose bubbles as an ordered list (texts);
  // bot-engine appends the action bubble, runs the honesty guards per
  // bubble, and the webhook sends each bubble as its own WhatsApp message.
  const bubbleCount = proseResults.length + (survivingCall ? 1 : 0);
  if (bubbleCount === 1) {
    return { text: proseResults[0].text, expertsUsed, totalCost: baseCost, functionCall: survivingCall };
  }

  const proseCap = survivingCall ? MAX_BUBBLES - 1 : MAX_BUBBLES;
  const ordered = orderBubbles(proseResults, proseCap);
  if (proseResults.length > ordered.length) {
    console.log(`[EXPERT] multi-bubble cap: ${proseResults.length} prose answers, keeping ${ordered.length}, dropped: ${proseResults.filter(r => !ordered.includes(r)).map(r => r.expert).join(', ')}`);
  }
  return {
    text: ordered[0].text,
    texts: ordered.map(r => ({ expert: r.expert, expertName: r.expertName, text: r.text })),
    expertsUsed,
    totalCost: baseCost,
    functionCall: survivingCall,
  };
}

// ─── UTILITY FUNCTIONS ────────────────────────────────────────────

function formatHours(hours) {
  if (!hours) return 'Contact us for hours';
  if (typeof hours === 'string') return hours;
  // Live data shape: array of {day, isOpen, open_time, close_time}
  if (Array.isArray(hours)) {
    return hours
      .map(h => `${h.day}: ${h.isOpen === false ? 'Closed' : `${h.open_time}-${h.close_time}`}`)
      .join(', ');
  }
  if (typeof hours === 'object') {
    return Object.entries(hours).map(([d, t]) => `${d}: ${t}`).join(', ');
  }
  return 'Contact us for hours';
}

function estimateCost(usage) {
  if (!usage) return 0;
  const inputCost = (usage.prompt_tokens || 0) * 0.15 / 1000000;
  const outputCost = (usage.completion_tokens || 0) * 0.60 / 1000000;
  return inputCost + outputCost;
}

module.exports = {
  EXPERTS,
  classifyMessage,
  executeExpert,
  executeExperts,
  buildExpertPrompt,
  getClinicPersonality,
  isAvailabilityQuestion,
  MULTILINGUAL_BOOKING,
  MULTILINGUAL_AVAILABILITY,
  pickSurvivingFunctionCall,
  CALL_PRIORITY,
  orderBubbles,
  MAX_BUBBLES,
};
