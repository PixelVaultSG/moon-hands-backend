/**
 * Moon Hands — Intent Matcher
 * Detects up to 18 intents from patient messages.
 * Supports multi-intent: splits by conjunctions, checks each segment.
 * 
 * Returns: [{ intent, confidence, params }]
 *   intent: string identifier
 *   confidence: 0.0-1.0
 *   params: extracted entities (treatment name, date, etc.)
 */

// ─── CONJUNCTIONS FOR MULTI-INTENT SPLITTING ──────────────────────

const CONJUNCTIONS = /\s+(?:and|also|plus|as well as|\&|\/)\s+|\s*[,;]\s+/i;

// ─── INTENT PATTERN DEFINITIONS ────────────────────────────────────

const INTENT_PATTERNS = {
  greeting: {
    // CRITICAL: Must be a PURE greeting with nothing else.
    // "Hi" ✓  "Hi there" ✗  "Hello! How are you" ✗  "hi, i want to book" ✗
    // Uses negative lookahead to reject multi-word non-greetings.
    // Typo-tolerant: "H", "Hi", "Hii", "Hey", "Hello" all match.
    // A lone "h" is almost always a mistyped greeting — show the menu, not a generic reply.
    regex: /^(hi+|hello+|hey+|h+|yo+|good\s+(morning|afternoon|evening)|gm|howdy)(\s+there)?[\s!?.]*$/i,
    keywords: ['hi', 'hello', 'hey', 'good morning', 'good afternoon'],
    weight: 1.0,
  },
  
  goodbye: {
    regex: /^(bye+|thanks?|thank\s+you|see\s+you|ok\s+(?:bye|thanks)|got\s+it)[\s!]*$/i,
    keywords: ['bye', 'thank you', 'thanks', 'see you'],
    weight: 1.0,
  },
  
  operating_hours: {
    regex: /(?:what\s+(?:time|hours)|when\s+(?:do\s+you\s+open|are\s+you\s+open|do\s+you\s+close|is\s+the\s+last)|opening\s+(?:hours|time)|closing\s+(?:hours|time)|are\s+you\s+open\s+(?:today|tomorrow|on\s+\w+)|business\s+hours)/i,
    keywords: ['hours', 'open', 'close', 'what time', 'opening', 'closing', 'business hours'],
    weight: 0.9,
  },
  
  location: {
    regex: /(?:where\s+(?:are\s+you|is\s+(?:the\s+)?clinic|are\s+you\s+located|do\s+i\s+find)|address|location|how\s+to\s+get\s+(?:there|to)|(?:clinic|shop)\s+near|nearest\s+(?:mrt|bus|mrt\s+station)|parking)/i,
    keywords: ['where', 'address', 'location', 'how to get', 'find you', 'parking', 'nearby', 'near', 'location & contact'],
    weight: 0.9,
  },
  
  pricing_specific: {
    // Handles: "how much is botox", "price of hifu", "botox how much", "hifu price?"
    // The reversed form (.+?)\s+(?:how\s+much|price|cost) catches "botox how much"
    regex: /(?:how\s+much(?:\s+(?:is|for|does))?|what\s+(?:is\s+the\s+price|does\s+it\s+cost)|price\s+(?:of|for))\s+(.+?)(?:\?|$|\s+(?:cost|price))|(.+?)\s+(?:how\s+much|price|cost)[?\s]*$/i,
    keywords: ['how much is', 'price of', 'cost of', 'what is the price'],
    weight: 0.95,
    extract: (match) => {
      const treatment = (match[1] || match[2])?.trim().toLowerCase();
      if (!treatment) return {};
      // Reject garbage captures that aren't treatment names
      const garbageWords = ['are your', 'roughly', 'about', 'around', 'please', 'pls', 'thank', 'thanks'];
      if (garbageWords.some(g => treatment.includes(g))) return {};
      // Reject captures that are too short or too generic
      if (treatment.length < 3) return {};
      const genericWords = ['service', 'treatment', 'procedure', 'consultation', 'booking', 'appointment', 'slot', 'here', 'there'];
      if (genericWords.some(g => treatment.includes(g))) return {};
      return { treatment };
    }
  },
  
  pricing_general: {
    regex: /(?:how\s+much|what\s+(?:are\s+the\s+prices|is\s+the\s+pricing)|price\s+list|pricing|cost\s+list|do\s+you\s+have\s+a\s+price|are\s+the\s+(?:prices|rates))/i,
    exclude: /(?:how\s+much\s+(?:is|for|does)\s+\w+)/i, // Exclude specific treatment pricing
    keywords: ['how much', 'pricing', 'price list', 'cost'],
    weight: 0.85,
  },
  
  service_inquiry: {
    // Specific treatment inquiry: "do you do Botox?", "can i get HIFU?", "botox?"
    // CRITICAL: The "can i get" pattern excludes booking words (slot, appointment, booking)
    // so "can i get a slot" goes to booking_request instead.
    regex: /(?:do\s+(?:you|u)\s+(?:do|have|offer)\s+(.+?)(?:\?|$)|can\s+i\s+get\s+(?:a|an)?\s*(?!slot|appointment|booking)(.+?)(?:\?|$)|is\s+(.+?)\s+available|^(botox|filler|hifu|rejuran|thread|laser|facial|peel|microneedling|picosure)s?\??$|(?:know|learn)\s+more\s+about\s+(.+?)(?:\?|$)|tell\s+me\s+(?:more\s+)?about\s+(.+?)(?:\?|$)|(?:more|details?|info)\s+(?:about|on)\s+(.+?)(?:\?|$))/i,
    keywords: ['do you do', 'can i get', 'is available', 'know more about', 'tell me about', 'botox', 'filler', 'hifu', 'rejuran', 'thread', 'laser', 'facial', 'peel'],
    weight: 0.85,
    extract: (match, msg) => {
      // match[1] = do you have CAPTURE, match[2] = can i get CAPTURE,
      // match[3] = is CAPTURE available, match[4] = standalone treatment
      // match[5] = know/learn more about CAPTURE, match[6] = tell me about CAPTURE, match[7] = details on CAPTURE
      let treatment = match[1] || match[2] || match[3] || match[4] || match[5] || match[6] || match[7];
      if (treatment) {
        treatment = treatment.trim().toLowerCase().replace(/\?$/, ''); // Remove trailing ?
        // Verify it's a treatment name, not generic words
        const genericWords = ['service', 'treatment', 'procedure', 'consultation', 'booking', 'appointment', 'slot', 'here', 'there'];
        if (!genericWords.some(g => treatment.includes(g))) {
          return { treatment };
        }
      }
      return {};
    }
  },

  service_list: {
    // Handles: "what services do you offer", "what treatment do you offer",
    // "show me your treatments", "what can you do?", "list of services"
    // CRITICAL: "treatment" and "service" are INTERCHANGEABLE — patients use both.
    // Both singular and plural forms must match. "treatment info" also included.
    // Also handles: "what services and treatments do you offer" (compound form)
    // TOLERANT: Leading words can be typos/gibberish — we look for "services/treatments" + "offer/have/available"
    regex: /(?:what|wat|which|hat|hot|how)\s+(?:services?|treatments?)\s+(?:do\s+(?:you|u)\s+(?:offer|have)|are\s+(?:available|there|offered)|info)|what\s+(?:do\s+(?:you|u)\s+(?:do|offer|have)|can\s+(?:you|u)\s+do)|list\s+(?:of\s+)?(?:services?|treatments?|procedures)|(?:show|give|tell)\s+me\s+(?:the\s+)?(?:services?|treatments?|menu|list|options)|(?:what|wat)\s+(?:do\s+(?:you|u)\s+)?have[?\s]*$|(?:treatment|service)\s+(?:list|menu|info)|(?:what|wat|which)\s+(?:services?|treatments?)\s+(?:and|&)\s+(?:services?|treatments?)\s+(?:do\s+(?:you|u)\s+(?:offer|have)|are\s+(?:available|there|offered))|(?:^|\s)(?:services?|treatments?)\s+(?:do\s+(?:you|u)\s+(?:offer|have)|are\s+(?:available|there|offered))|\btreatments?\s+&\s+services?\b/i,
    keywords: ['what services', 'what treatments', 'what treatment', 'treatment info', 'what do you offer', 'what do you have', 'list of services', 'list of treatments', 'wat services', 'show me', 'what can you do', 'treatment list', 'service list', 'services and treatments', 'treatments and services', 'services do you', 'treatments do you', 'treatments & services'],
    weight: 0.9,
  },
  
  clarification: {
    // Follow-up to vague answers: "Such as?", "Like what?", "What kind?", "Examples?"
    // Must be short (1-3 words) and contain a question
    regex: /^(?:such\s+as|like\s+what|what\s+kind|examples?[?]?|what\s+types?|what\s+else|and[?]?|what[?]|tell\s+me\s+more)[?\s]*$/i,
    keywords: ['such as', 'like what', 'what kind', 'examples'],
    weight: 0.95, // High confidence — these are unambiguous
  },
  
  confirmation_yes: {
    // Short affirmative in conversation context: "Yes", "Yeah", "Sure", "Okay", "Ok"
    // Also handles: "Yes please", "Yes sure", "Yes thanks", "Yes of course"
    // Must start with confirmation word but can have trailing polite words
    regex: /^(?:yes|yeah|yup|sure|okay|ok|ok[ay]|yep|yah|alright|definitely|absolutely|of\s+course)(?:\s+(?:please|sure|thank\s+you|thanks|of\s+course|why\s+not|i\s+do))?[!.\s]*$/i,
    keywords: ['yes', 'yeah', 'sure', 'okay', 'ok', 'yes please', 'yes sure', 'definitely', 'absolutely', 'of course'],
    weight: 0.8, // Needs conversation context to be meaningful
  },
  confirmation_no: {
    // Short negative in conversation context
    regex: /^(?:no|nah|nope|not\s+(?:now|really)|maybe\s+(?:later|another\s+time))[!\.\s]*$/i,
    keywords: ['no', 'nah', 'nope'],
    weight: 0.8,
  },
  
  booking_request: {
    // Handles: "can I book?", "I want to make a booking", "can I come tomorrow"
    // "i want hifu" — treatment name after "i want" implies booking intent
    // CRITICAL: "I would like do a chemical peel" (no "to") must match — patients drop "to"
    // Also: "I'd like to get Botox", "I wanna do microneedling"
    // Also handles WhatsApp interactive button titles: "3. Book Appointment"
    // v2.5.32 (C3): Malay booking entry — "Saya nak jumpa doctor", "nak tempah",
    // "buat temujanji" now enter the deterministic booking flow instead of the
    // LLM improvising one (it asked for the patient's phone — which we have — and
    // the next "Yes" restarted the flow at the date question).
    regex: /(?:i\s+(?:want|would\s+like|wanna)\s+(?:to\s+)?(?:book|make|schedule)|can\s+i\s+(?:book|make|schedule|come)|(?:book|schedule|make)\s+(?:an?\s+)?(?:appointment|booking|slot)|(?:i\s+want|looking\s+for)\s+(?:an?\s+)?(?:slot|appointment)|when\s+(?:can|is)\s+i\s+(?:book|come)|next\s+available|earliest\s+(?:slot|appointment)|i\s+(?:want|wanna)\s+(?:to\s+)?(?:botox|filler|hifu|laser|facial|rejuran|thread|peel|microneedling)|i\s+(?:want|would\s+like|wanna)\s+(?:to\s+)?(?:do|get|have)\s+(?:a\s+)?(?:chemical\s+peel|botox|filler|hifu|laser|facial|rejuran|thread|peel|microneedling|treatment|service)|i\s+(?:want|would\s+like|wanna)\s+(?:to\s+)?do\s+(?:a\s+)?(?:chemical\s+peel|botox|filler|hifu|laser|facial|rejuran|thread|peel|microneedling|treatment|service)|i\s+(?:want|would\s+like|wanna)\s+do\s+(?:a\s+)?(?:chemical\s+peel|botox|filler|hifu|laser|facial|rejuran|thread|peel|microneedling|treatment|service)|\bbook\s+appointment\b|\b(?:saya\s+)?(?:nak|mahu|ingin)\s+(?:jumpa|tempah|tempahkan|buat\s+temujanji|buat\s+appointment)\b|\b(?:tempah|tempahkan)\s+(?:temujanji|slot)\b|\bbuat\s+temujanji\b)/i,
    keywords: ['book', 'appointment', 'schedule', 'slot', 'booking', 'i want to come', 'available slots', 'i would like', 'i want to do', 'i would like to do', 'i wanna do', 'book appointment'],
    weight: 0.9,
    extract: (match, msg) => {
      // Try to extract date preference
      const dateMatch = msg.match(/(?:next\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|this\s+week|next\s+week)/i);
      // Try to extract treatments mentioned — include spaced variants
      const knownTreatments = ['botox', 'filler', 'hifu', 'rejuran', 'thread', 'laser', 'facial', 'chemical peel', 'peel', 'microneedling', 'micro needling', 'picosure'];
      const foundTreatments = knownTreatments.filter(t => msg.toLowerCase().includes(t));
      // Normalize: micro needling → microneedling
      const normalized = foundTreatments.map(t => t === 'micro needling' ? 'microneedling' : t);
      const result = {};
      if (dateMatch) result.preferred_day = dateMatch[1];
      if (normalized.length > 0) result.treatments = [...new Set(normalized)];
      return result;
    }
  },
  
  cancel_request: {
    // v2.5.32 (C3): Malay cancel — "batalkan temujanji saya", "nak batal".
    // Weight 0.95 > booking_request 0.9, so "nak batalkan temujanji"
    // (matches both) resolves as a CANCEL, never a booking.
    regex: /(?:cancel|delete|remove)\s+(?:my\s+)?(?:appointment|booking)|i\s+(?:want|need|would\s+like)\s+to\s+cancel|(?:can\s+i|how\s+do\s+i)\s+cancel|\bbatal\w*\b|\bpembatalan\b/i,
    keywords: ['cancel', 'delete booking'],
    weight: 0.95,
  },
  
  reschedule_request: {
    // Handles: "reschedule my appointment", "change my booking", "shift my appt"
    // "appt" is common abbreviation for appointment. "change my slot" also included.
    // v2.2.5: bare "reschedule" with no object ("I need to reschedule") and the
    // "cannot make it" family — both used to fall through to the expert LLM,
    // which chatted and did nothing (prod black hole, 2026-10-29).
    // v2.3.5: tolerate articles ("change THE time and date of my appointment")
    // and bare date/time/session objects ("change my time") — the most natural
    // phrasings were slipping to the LLM, which invented a phone-verification
    // ritual and stalled (prod, 2026-11-02).
    // v2.5.44 (Ash UVT, 17 Dec): treatment/service/therapy objects and the
    // "switch" verb. "I need to change treatment" matched NOTHING here, fell
    // through to OpenAI and got a medical-advice refusal from MADS layer 2.
    // The exclude veto keeps that fix booking-only: the same words carrying
    // clinical context ("change treatment for my back pain") must NOT enter
    // the edit flow — they stay on the MADS path like every symptom message.
    // The veto fires only when a treatment-object edit AND a clinical term
    // co-occur; logistics edits with symptoms ("can't make it, back hurts")
    // keep their existing behavior.
    regex: /\breschedule\b|(?:change|move|shift|switch)\s+(?:(?:my|the|this)\s+)?(?:appointment|booking|appt|slot|date|time|session|treatments?|services?|therap(?:y|ies))|(?:can\s+i|i\s+(?:want|need|would\s+like)\s+to)\s+(?:change|move|shift|switch)\s+(?:(?:my|the|this)\s+)?(?:appointment|booking|date|time|slot|session|treatments?|services?|therap(?:y|ies))|different\s+(?:date|time|day|treatments?|services?|therap(?:y|ies))|can\s*(?:not|'t)\s+make\s+it|won'?t\s+be\s+able\s+to\s+make\s+it|unable\s+to\s+make\s+(?:it|my\s+appointment)/i,
    exclude: /(?=[\s\S]*(?:change|move|shift|switch|different)\s+(?:(?:my|the|this)\s+)?(?:treatments?|services?|therap(?:y|ies)))(?=[\s\S]*\b(?:pain|hurts?|hurting|aches?|aching|sore|soreness|worse|worsening|numb|numbness|tingl\w*|injur\w*|swell\w*|swollen|dizzy|dizziness|fever|vomit\w*|bleed\w*|pregnant|pregnancy|breastfeed\w*|safe|safer|safest|suitable|recommend\w*|advice|advise|conditions?|symptoms?|diagnos\w*|slipped\s+disc|herniated|sciatica|scoliosis|migraines?|headaches?|spasms?|fractures?|sprains?|strains?|surgery|surgeries|medications?|medicine|allerg\w*|diabet\w*|cancer|osteoporosis|blood\s+thinners?)\b)/i,
    keywords: ['reschedule', 'change appointment', 'change my slot', 'move booking', 'shift my', 'cannot make it', "can't make it", 'change the time', 'change the date', 'change my time', 'change my date', 'change treatment', 'change my treatment', 'switch treatment', 'change service', 'different treatment'],
    weight: 0.95,
  },

  edit_details_request: {
    // "I want to edit my Handphone number", "change my name", "update my contact details"
    // v2.3.5: typed detail-edit requests used to fall through to the expert LLM,
    // which punted patients to the clinic's phone number — the same WABA line
    // they were already texting (prod, 2026-11-02). Routes into the
    // deterministic edit flow (startEditBookingFlow) instead.
    // Objects are identity fields ONLY — date/time/slot belong to reschedule_request.
    regex: /(?:edit|chang\w+|updat\w+|correct\w*)\s+(?:my|the)\s+(?:name|phone|handphone|hp|mobile|contact|number|email|e-mail|address|details?|particulars)\b/i,
    keywords: ['edit my details', 'change my details', 'update my details', 'change my name', 'change my number', 'edit my number', 'change my phone'],
    weight: 0.95,
  },
  
  check_appointment: {
    regex: /(?:when\s+is|what\s+(?:time|day)\s+is|do\s+i\s+have)\s+(?:my\s+)?(?:appointment|booking|next\s+session)|check\s+(?:my\s+)?(?:appointment|booking)|my\s+(?:appointment|booking)\s+(?:details|time|date|when)|i\s+have\s+a\s+booking/i,
    keywords: ['when is my', 'my appointment', 'my booking', 'do i have an appointment'],
    weight: 0.95,
  },
  
  faq_prep: {
    // "what should i do before treatment", "anything to do before botox", "prep needed"
    regex: /(?:what\s+(?:should|do|to)\s+i\s+(?:do|need|have)\s+(?:to\s+)?(?:prepare|do)\s+(?:before|prior\s+to)|preparation\s+(?:before|for)|before\s+(?:the\s+)?(?:treatment|procedure)|prep\s+(?:needed|required)|any\s+(?:preparation|prep|things\s+to\s+do)\s+before|anything\s+to\s+do\s+before)/i,
    keywords: ['prepare', 'before treatment', 'preparation', 'prep needed', 'anything to do before'],
    weight: 0.85,
    extract: (match, msg) => {
      const treatmentMatch = msg.match(/before\s+(?:the\s+)?(\w+(?:\s+\w+){0,3})/i);
      return treatmentMatch ? { treatment: treatmentMatch[1].trim() } : {};
    }
  },
  
  faq_aftercare: {
    regex: /(?:aftercare|after\s+(?:the\s+)?(?:treatment|procedure)|what\s+(?:should|do)\s+i\s+(?:do|avoid)\s+after|care\s+after|post[\s-]?(?:treatment|care|procedure)|recovery|downtime|how\s+long\s+(?:before|until)|when\s+can\s+i\s+(?:wash|exercise|makeup|go\s+out|swim))/i,
    keywords: ['aftercare', 'after treatment', 'post treatment', 'recovery', 'downtime'],
    weight: 0.85,
    extract: (match, msg) => {
      const treatmentMatch = msg.match(/after\s+(?:the\s+)?(\w+(?:\s+\w+){0,3})/i);
      return treatmentMatch ? { treatment: treatmentMatch[1].trim() } : {};
    }
  },

  faq: {
    // Generic FAQ / common questions — handles WhatsApp interactive button "Common Questions"
    // and general "I have a question", "what should I know", "help"
    regex: /\bcommon\s+questions?\b|\bfrequently\s+asked\b|\bfaq\b|i\s+have\s+a\s+question|what\s+should\s+i\s+know|tell\s+me\s+more|general\s+questions?|questions?\s+about/i,
    keywords: ['common questions', 'faq', 'frequently asked', 'i have a question', 'what should i know', 'general questions', 'tell me more'],
    weight: 0.85,
  },
  
  language_switch: {
    regex: /(?:can\s+you\s+(?:speak|talk|reply|respond)\s+(?:in\s+)?(?:chinese|mandarin|中文|华文)|你会说中文吗|请说中文|中文|说中文|can\s+you\s+(?:speak|talk)\s+chinese|do\s+you\s+speak\s+(?:chinese|mandarin|malay|tamil)| Malay|bahasa|tamil)/i,
    keywords: ['chinese', 'mandarin', 'malay', 'tamil', '中文'],
    weight: 0.9,
    extract: (match, msg) => {
      const langMatch = msg.match(/(chinese|mandarin| Malay|bahasa|tamil|中文)/i);
      return langMatch ? { language: langMatch[1] } : {};
    }
  },
  
  human_handoff: {
    // "speak to someone", "talk to a person", "real person please", "i want a human"
    regex: /(?:speak|talk)\s+(?:to\s+(?:a\s+)?)?(?:human|person|staff|doctor|nurse|receptionist|someone)|real\s+(?:person|human)|i\s+want\s+(?:a\s+)?(?:human|person|real\s+person|staff)|transfer\s+(?:me\s+)?to\s+(?:a\s+)?(?:human|staff|person)|can\s+i\s+speak\s+to|call\s+me/i,
    keywords: ['human', 'staff', 'doctor', 'speak to someone', 'talk to someone', 'real person', 'transfer'],
    weight: 0.9,
  },
  
  complaint: {
    regex: /(?:complaint|unhappy|disappointed|terrible|awful|horrible|worst|bad\s+experience|not\s+happy|very\s+(?:angry|upset)|problem\s+with|issue\s+with|poor\s+service)/i,
    keywords: ['complaint', 'unhappy', 'terrible', 'problem'],
    weight: 0.95,
  },
  
  waitlist_request: {
    // "no slots available", "fully booked", "all appointments taken"
    // Higher weight (0.95) than booking_request (0.9) to win when both match
    regex: /(?:waitlist|waiting\s+list|add\s+me\s+(?:to\s+)?(?:the\s+)?wait|no\s+(?:slot|appointment|space|availability)\s+(?:available)?|fully\s+booked|all\s+(?:slot|appointment|appt)s?\s+(?:are\s+)?taken|put\s+me\s+on\s+(?:the\s+)?wait)/i,
    keywords: ['waitlist', 'no slot', 'no slots', 'fully booked', 'waiting list', 'all taken'],
    weight: 0.95,
  },
};

// ─── MULTI-INTENT DETECTION ───────────────────────────────────────

/**
 * Main entry point. Analyzes message and returns all matched intents.
 * Handles multi-intent by splitting on conjunctions.
 */
function matchIntents(message, conversationHistory = [], isFirstContact = true) {
  const normalized = message.toLowerCase().trim();
  
  // Strategy: Check full message first, then split by conjunctions
  let allMatches = [];
  
  // Try full message match (catches intents that span across conjunctions)
  const fullMatches = findIntentsInSegment(normalized, isFirstContact);
  allMatches.push(...fullMatches);
  
  // Split by conjunctions and check each segment
  const segments = normalized.split(CONJUNCTIONS).filter(s => s.length > 3);
  
  if (segments.length > 1) {
    for (const segment of segments) {
      const segmentMatches = findIntentsInSegment(segment.trim());
      // Only add intents not already found
      for (const match of segmentMatches) {
        if (!allMatches.some(m => m.intent === match.intent)) {
          allMatches.push(match);
        }
      }
    }
  }
  
  // Deduplicate and sort by confidence
  allMatches = deduplicateIntents(allMatches);
  allMatches.sort((a, b) => b.confidence - a.confidence);
  
  // Apply conversation context (e.g., if last message was about Botox, "How much is it?" → pricing)
  allMatches = applyContext(allMatches, conversationHistory);
  
  return allMatches;
}

/**
 * Check a single text segment against all intent patterns.
 */
function findIntentsInSegment(segment, isFirstContact = true) {
  const matches = [];
  
  for (const [intentName, pattern] of Object.entries(INTENT_PATTERNS)) {
    // Pure greetings ("Hi", "Hello") ALWAYS match — even mid-conversation.
    // When a patient re-opens the chat with a greeting, they expect the welcome
    // menu. Booking states are intercepted earlier in the router, so this cannot
    // hijack an in-progress booking.

    let matched = false;
    let params = {};
    let confidence = 0;
    
    // Check regex match
    if (pattern.regex) {
      const regexMatch = segment.match(pattern.regex);
      if (regexMatch) {
        matched = true;
        confidence = pattern.weight || 0.8;
        
        // Extract parameters if extractor defined
        if (pattern.extract) {
          try {
            params = pattern.extract(regexMatch, segment) || {};
          } catch (e) {
            params = {};
          }
          // If extractor returns empty params for inquiry-type intents,
          // the match was too generic — reject it
          if (Object.keys(params).length === 0 && 
              (intentName === 'service_inquiry' || intentName === 'pricing_specific')) {
            matched = false;
            confidence = 0;
          }
        }
      }
    }
    
    // Fallback: keyword matching (lower confidence)
    // Uses word boundary matching to prevent substring false positives:
    // "hifu" must NOT match greeting keyword "hi" (but "hi" or "hifu " should)
    // Greeting is SKIPPED — regex-only to prevent "Hi there" from matching
    if (!matched && pattern.keywords && intentName !== 'greeting') {
      const keywordMatches = pattern.keywords.filter(kw => {
        const kwLower = kw.toLowerCase();
        // For single-word keywords, require word boundary
        if (!kwLower.includes(' ')) {
          const regex = new RegExp(`\\b${kwLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
          return regex.test(segment);
        }
        // For multi-word keywords, use substring (phrase match)
        return segment.includes(kwLower);
      });
      if (keywordMatches.length > 0) {
        matched = true;
        confidence = (pattern.weight || 0.8) * 0.7; // Lower confidence for keyword-only
      }
    }
    
    // Apply exclusion patterns
    if (matched && pattern.exclude) {
      if (pattern.exclude.test(segment)) {
        matched = false;
      }
    }
    
    if (matched && confidence > 0.5) {
      matches.push({ intent: intentName, confidence, params });
    }
  }
  
  return matches;
}

/**
 * Remove duplicate intents, keeping the highest confidence one.
 */
function deduplicateIntents(matches) {
  const seen = new Map();
  
  for (const match of matches) {
    const existing = seen.get(match.intent);
    if (!existing || match.confidence > existing.confidence) {
      seen.set(match.intent, match);
    }
  }
  
  return Array.from(seen.values());
}

/**
 * Apply conversation context to improve intent matching.
 * E.g., if patient asked about Botox 2 messages ago and now says "How much?",
 * infer pricing_specific for Botox.
 */
function applyContext(matches, history) {
  if (matches.length > 0 || history.length === 0) return matches;
  
  // Check last few messages for context
  const lastUserMessages = history
    .filter(h => h.role === 'user')
    .slice(-3);
  
  if (lastUserMessages.length === 0) return matches;
  
  const lastMsg = lastUserMessages[lastUserMessages.length - 1].content || '';
  const lastNormalized = lastMsg.toLowerCase();
  
  // Context: previous message mentioned a treatment, current is vague pricing
  const treatmentInContext = extractTreatmentFromMessage(lastNormalized);
  
  if (treatmentInContext && matches.length === 0) {
    // Patient previously mentioned a treatment, now asks vague question
    const vaguePricing = /^(how\s+much|what.*price|price)/i;
    // This would need the current message, handled in smart-router
  }
  
  return matches;
}

/**
 * Try to extract a treatment name from a message.
 */
function extractTreatmentFromMessage(message) {
  const commonTreatments = [
    'botox', 'filler', 'facial', 'laser', 'hifu', 'thermage',
    'ultherapy', 'thread lift', 'microneedling', 'peel', 'hydrafacial',
    'pdo thread', 'rejuran', 'profhilo', 'bbl', 'ipl',
    'coolsculpting', 'emsculpt', 'thermage flx', 'ultraformer',
    'skin booster', 'dermal filler', 'lip filler', 'nose filler',
    ' jaw reduction', 'face slimming', 'double chin',
  ];
  
  for (const treatment of commonTreatments) {
    if (message.includes(treatment)) return treatment;
  }
  return null;
}

// ─── CHINESE SUPPORT ──────────────────────────────────────────────

const CHINESE_INTENTS = {
  // Order matters: specific intents BEFORE general ones
  // e.g., cancel_request before booking_request, check_appointment before booking_request
  greeting: /^(你好|您好|嗨|哈啰|在吗|有人在吗|你好呀)[!！]?$/,
  goodbye: /^(谢谢|感谢|拜拜|再见|好的谢谢|知道了)[!！]?$/,
  operating_hours: /(?:营业时间|几点开门|几点关门|什么时候营业|开到几点|几点到几点|周末开吗)/,
  location: /(?:地址|在哪里|怎么去|位置|靠近哪里|附近有什么)/,
  // pricing_specific: treatment name + price question (mixed Chinese-English OK)
  pricing_specific: /(?:botox|filler|hifu|laser|facial|thread|rejuran|皮秒|水光针|玻尿酸|肉毒素|热玛吉|[a-z]+).*?(?:多少钱|怎么收费|价格)/i,
  // pricing_general: just asking about price
  pricing_general: /^(?:价格表|价目表|怎么收费|多少钱|贵不贵)$/,
  // cancel_request BEFORE booking_request to avoid "取消预约" matching booking
  cancel_request: /(?:取消预约|我要取消|取消我的|删掉预约|想取消)/,
  // check_appointment BEFORE booking_request
  check_appointment: /(?:我的预约|查询预约|查我的|我的booking|我预约了什么时候|我book了)/,
  // booking_request comes after more specific intents
  booking_request: /(?:我要预约|想预约|可以预约吗|有位置吗|有空位吗)/,
  human_handoff: /(?:人工|真人|客服|工作人员|找医生)/,
  language_switch: /(?:可以说中文吗|中文|华文|会说中文吗)/,
};

/**
 * Check if message is Chinese and match Chinese intents.
 */
function matchChineseIntents(message, isFirstContact = true) {
  const matches = [];
  
  for (const [intent, regex] of Object.entries(CHINESE_INTENTS)) {
    // Pure greetings always match (see note in findIntentsInSegment)
    if (regex.test(message)) {
      matches.push({ intent, confidence: 0.9, params: {} });
    }
  }
  
  return matches;
}

// Override main function to include Chinese
const originalMatchIntents = matchIntents;
module.exports.matchIntents = function(message, history, isFirstContact = true) {
  // Detect if message has Chinese characters
  const hasChinese = /[\u4e00-\u9fff]/.test(message);
  
  if (hasChinese) {
    const chineseMatches = matchChineseIntents(message, isFirstContact);
    if (chineseMatches.length > 0) return chineseMatches;
  }
  
  return originalMatchIntents(message, history, isFirstContact);
};

module.exports.extractTreatmentFromMessage = extractTreatmentFromMessage;
module.exports.INTENT_PATTERNS = INTENT_PATTERNS;
