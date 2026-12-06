/**
 * Moon Hands — WhatsApp Interactive Messages
 * 
 * Generates 360dialog-compatible interactive message payloads:
 *   - List Messages: Menu with up to 10 options (for welcome/services)
 *   - Quick Reply Buttons: Up to 3 buttons (for yes/no confirmations)
 * 
 * These reduce ambiguity, eliminate typos, and guide patients through
 * structured choices — key for top 3% SaaS bot UX.
 */

// ─── WHATSAPP API LIMITS ─────────────────────────────────────────
// WhatsApp rejects the ENTIRE list/button message if any row violates
// these limits — the customer then sees nothing at all (silent failure).
//   row title ≤ 24 chars · row description ≤ 72 · row id ≤ 200
//   ≤ 10 rows per section · button title ≤ 20 chars · ≤ 3 buttons
// We clamp everything here so one bad service name can never kill a menu.
// Also: duplicate row IDs (e.g. a service added twice) reject the message,
// so IDs are deduplicated with a numeric suffix.

function clampText(s, max) {
  const str = String(s ?? '');
  return str.length > max ? str.slice(0, max - 1) + '…' : str;
}

function uniqueIds(rows) {
  const seen = new Set();
  return rows.map(r => {
    let id = clampText(r.id, 200) || 'row';
    if (seen.has(id)) {
      let i = 2;
      while (seen.has(`${id}_${i}`)) i++;
      id = `${id}_${i}`;
    }
    seen.add(id);
    return { ...r, id };
  });
}

/**
 * Build a List Message payload for 360dialog
 * Used for: Welcome menu, service categories, treatment selection
 */
function buildListMessage({ header, body, footer, buttonText, rows, sections }) {
  const clampRow = r => ({
    id: r.id,
    title: clampText(r.title, 24),
    description: r.description ? clampText(r.description, 72) : undefined
  });
  let safeSections;
  if (sections && sections.length > 0) {
    // WhatsApp allows ≤10 rows TOTAL across sections — budget top-down
    let budget = 10;
    safeSections = [];
    for (const sec of sections) {
      if (budget <= 0) break;
      const secRows = uniqueIds(sec.rows || []).slice(0, budget).map(clampRow);
      if (secRows.length > 0) {
        safeSections.push({ title: clampText(sec.title || 'Menu', 24), rows: secRows });
        budget -= secRows.length;
      }
    }
  } else {
    safeSections = [{
      title: 'Menu',
      rows: uniqueIds(rows || []).slice(0, 10).map(clampRow)
    }];
  }
  return {
    type: 'interactive',
    interactive: {
      type: 'list',
      header: header ? { type: 'text', text: clampText(header, 60) } : undefined,
      body: { text: clampText(body, 1024) },
      footer: footer ? { text: clampText(footer, 60) } : undefined,
      action: {
        button: clampText(buttonText || 'View Menu', 20),
        sections: safeSections
      }
    }
  };
}

/**
 * Build Quick Reply Buttons payload for 360dialog
 * Used for: Yes/No confirmations, cancel/keep, reschedule options
 */
function buildQuickReplyButtons({ body, footer, buttons }) {
  const safeButtons = uniqueIds((buttons || []).slice(0, 3)).map(b => ({
    type: 'reply',
    reply: {
      id: b.id,
      title: clampText(b.title, 20)
    }
  }));
  return {
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: clampText(body, 1024) },
      footer: footer ? { text: clampText(footer, 60) } : undefined,
      action: {
        buttons: safeButtons
      }
    }
  };
}

// ─── PRE-BUILT TEMPLATES ──────────────────────────────────────────

// Services-row wording follows the clinic's industry (client_configs.config.industry).
// Aesthetic wording is preserved for aesthetic clinics; everything else gets
// neutral or industry-specific wording — never "aesthetic" for a chiropractor.
const WELCOME_VERTICAL_DESCRIPTIONS = {
  aesthetic: 'Browse our aesthetic treatments and pricing',
  aesthetics: 'Browse our aesthetic treatments and pricing',
  chiropractic: 'Browse our chiropractic treatments and pricing',
  dental: 'Browse our dental treatments and pricing',
  physiotherapy: 'Browse our physiotherapy treatments and pricing',
};

function getWelcomeList(clinicName, agentName, industry) {
  const servicesDesc = WELCOME_VERTICAL_DESCRIPTIONS[(industry || '').toLowerCase()] || 'Browse our treatments and pricing';
  return buildListMessage({
    header: `Welcome to ${clinicName}`,
    body: `Hi there! I'm ${agentName}, your virtual assistant. How can I help you today?`,
    footer: 'Tap an option below',
    buttonText: 'Get Started',
    rows: [
      { id: 'services', title: '1. Treatments & Services', description: servicesDesc },
      { id: 'location', title: '2. Location & Contact', description: 'Address, directions, phone number, hours' },
      { id: 'book', title: '3. Book Appointment', description: 'Schedule your visit with us' },
      { id: 'faq', title: '4. Common Questions', description: 'Answers to frequently asked questions' }
    ]
  });
}

function getBookingConfirmationButtons(date, time, treatment) {
  return buildQuickReplyButtons({
    body: `Confirm your booking:\n📅 ${date} at ${time}\n💆 ${treatment}\n\nShall I proceed?`,
    footer: 'Tap Yes to confirm',
    buttons: [
      { id: 'confirm_yes', title: '✅ Yes, book it' },
      { id: 'confirm_no', title: '❌ No, cancel' },
      { id: 'confirm_change', title: '📝 Change details' }
    ]
  });
}

function getYesNoButtons(question, footer = null) {
  return buildQuickReplyButtons({
    body: question,
    footer: footer || 'Tap an option',
    buttons: [
      { id: 'yes', title: '👍 Yes' },
      { id: 'no', title: '👎 No' }
    ]
  });
}

function getServiceListMessage(services) {
  const rows = services.slice(0, 10).map((s, i) => ({
    id: `service_${i}`,
    title: s.name,
    description: `${s.price || ''} ${s.duration || ''}, ${s.description?.substring(0, 40) || ''}`
  }));
  
  return buildListMessage({
    header: 'Our Treatments',
    body: 'Here are our most popular treatments. Tap one to learn more or book.',
    footer: `${services.length} treatments available`,
    buttonText: 'View Treatments',
    rows
  });
}

// ─── RESPONSE WRAPPER ─────────────────────────────────────────────
// The smart-router returns { text, source, ... } — we extend this to support
// interactive payloads by adding a `whatsappInteractive` field.

function withInteractive(baseResponse, interactivePayload) {
  return {
    ...baseResponse,
    whatsappInteractive: interactivePayload
  };
}

function getTreatmentInfoButtons(treatmentName) {
  return buildQuickReplyButtons({
    body: `Would you like to book ${treatmentName}?`,
    footer: 'Tap an option',
    buttons: [
      { id: 'book_this', title: '📅 Book Now' },
      { id: 'ask_more', title: '❓ Ask More' },
      { id: 'back_menu', title: '🏠 Main Menu' }
    ]
  });
}

/**
 * Rich treatment info card with description, price, duration
 * Buttons: Book This | Add Another | Back to List
 */
function getTreatmentInfoCard(service, selectedCount = 0) {
  const priceText = service.price ? `💰 ${service.price}` : '';
  const durationText = service.duration ? `⏱️ ${service.duration}min` : '';
  const descText = service.description || '';
  const header = `*${service.name}*`;
  const meta = [priceText, durationText].filter(Boolean).join('  ');
  const selectedBanner = selectedCount > 0 ? `\n\n🛒 You have ${selectedCount} treatment(s) selected` : '';
  
  const buttons = [
    { id: 'book_this', title: '📅 Book This' },
    { id: 'add_another', title: '➕ Add Another' },
    { id: 'back_list', title: '🔙 Back to List' }
  ];
  
  return buildQuickReplyButtons({
    body: `${header}\n${meta}\n\n${descText}${selectedBanner}`,
    footer: 'Tap to proceed',
    buttons
  });
}

/**
 * Edit menu — shown when user taps Edit on confirmation card
 */
function getEditMenuButtons(customBody) {
  // NOTE: when an interactive payload is sent, plain reply text is NOT
  // delivered — any context (e.g. which booking is being edited) MUST be
  // passed via customBody here, never in response.text.
  return buildListMessage({
    body: customBody || 'What would you like to change?',
    footer: 'Tap an option below',
    buttonText: 'Edit Options',
    rows: [
      { id: 'edit_date', title: '📅 Change Date', description: 'Pick a different day' },
      { id: 'edit_time', title: '🕐 Change Time', description: 'Select a different time slot' },
      { id: 'edit_treatment', title: '💆 Change Treatment', description: 'Switch to another service' },
      { id: 'edit_namephone', title: '👤 Your Details', description: 'Update your name and phone number' }
    ]
  });
}

/**
 * Multi-treatment selection buttons
 * Shows after user picks a treatment — lets them book immediately or add more.
 */
function getMultiTreatmentButtons(selectedTreatments, totalDuration, totalPrice) {
  // v2.2.1 (Ash): line-item display — every treatment on its own "+ " line
  // with duration and price, totals at the bottom, matching the booking
  // summary style. Accepts service objects ({name, duration, price}); bare
  // name strings still render (defensive).
  const lines = selectedTreatments.map(t => {
    if (typeof t === 'string') return `+ ${t}`;
    const bits = [];
    const dur = parseInt(t.duration);
    if (dur) bits.push(`${dur}min`);
    if (t.price) bits.push(t.price);
    return `+ ${t.name}${bits.length ? ` — ${bits.join(' · ')}` : ''}`;
  });
  const totalBits = [];
  if (totalDuration) totalBits.push(`⏱ ${totalDuration}min total`);
  if (totalPrice) totalBits.push(`💰 ${totalPrice}`);
  const totalsLine = totalBits.length ? `\n${totalBits.join(' · ')}` : '';
  const isPlural = selectedTreatments.length > 1;

  return buildQuickReplyButtons({
    body: `✅ Selected:\n${lines.join('\n')}${totalsLine}\n\nWould you like to book ${isPlural ? 'these treatments' : 'this treatment'}, or add more?`,
    footer: 'Tap an option',
    buttons: [
      { id: 'book_selected', title: `📅 Book ${isPlural ? 'These' : 'This'}` },
      { id: 'add_treatment', title: '➕ Add More' },
      { id: 'cancel', title: '❌ Cancel' }
    ]
  });
}

/**
 * Build date selection buttons (Quick Reply)
 * Shows up to 3 date options + "Other" as quick reply buttons.
 * Each button ID encodes the actual date: `date_YYYY-MM-DD`
 */
function getDateButtonOptions(dateOptions, customBody) {
  const buttons = dateOptions.map(d => ({
    id: `date_${d.date}`,
    title: d.label.length > 20 ? d.label.substring(0, 20) : d.label
  }));
  if (buttons.length < 3) {
    buttons.push({ id: 'date_other', title: '📅 Other Date' });
  }
  return buildQuickReplyButtons({
    body: customBody || 'When would you like to come in?',
    footer: 'Tap a date to see available times',
    buttons: buttons.slice(0, 3)
  });
}

/**
 * Build time slot buttons (Quick Reply)
 * Shows up to 3 time slots + "Other" as quick reply buttons.
 * v2.5.30: button IDs are SELF-DESCRIBING — when forDate (ISO YYYY-MM-DD,
 * the date these slots were fetched for) is supplied, each ID encodes both
 * date and time: `time_YYYY-MM-DD_HH-MM`. The tap handler re-validates the
 * embedded date against the patient's current flow, so a tap on an OLD list
 * can never silently book a stale slot. Without forDate the legacy undated
 * `time_HH-MM` format is emitted (defensive — never ship a broken ID).
 * NOTE: when an interactive payload is sent, the plain reply text is NOT
 * delivered — any explanation (e.g. "we close at 2pm on Saturdays") MUST be
 * passed via customBody or the patient never sees it.
 */
function getTimeSlotButtons(timeSlots, operatingHours, customBody, forDate = null) {
  const isoDate = (typeof forDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(forDate)) ? forDate : null;
  const buttons = timeSlots.map(t => ({
    id: isoDate ? `time_${isoDate}_${t.replace(/:/g, '-')}` : `time_${t.replace(/:/g, '-')}`,
    title: formatDisplayTime(t)
  }));
  if (buttons.length < 3) {
    buttons.push({ id: 'time_other', title: '⏰ Other Time' });
  }
  return buildQuickReplyButtons({
    body: customBody || `Here are available time slots:\n🕐 ${operatingHours || 'During operating hours'}`,
    footer: 'Tap a time to select it',
    buttons: buttons.slice(0, 3)
  });
}

function formatDisplayTime(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const dh = h > 12 ? h - 12 : (h === 0 ? 12 : h);
  return `${dh}:${String(m).padStart(2,'0')} ${ampm}`;
}

/**
 * Build category selection list
 * Groups services by their category field.
 */
function getCategoryListMessage(categories, consultService = null) {
  const catRows = categories.map((c, i) => ({
    id: `cat_${c.id}`,
    title: c.name,
    description: c.description || `${c.count || 0} treatment(s)`
  }));
  // Chiro first-visit shortcut (v2.1.9): the consultation is the product —
  // pin it above the categories so one tap goes straight to date picking.
  // Price/duration ride in the description because this skips the info card.
  if (consultService) {
    const descParts = [consultService.name];
    if (consultService.price) descParts.push(consultService.price);
    if (consultService.duration) descParts.push(`${consultService.duration} min`);
    return buildListMessage({
      header: 'Treatment Categories',
      body: 'What type of treatment are you looking for?',
      footer: 'Tap a category to browse',
      buttonText: 'Browse Categories',
      sections: [
        { title: 'First visit? Start here', rows: [{
          id: 'quick_consult',
          title: 'Book a Consultation',
          description: descParts.join(' · ')
        }]},
        { title: 'All categories', rows: catRows }
      ]
    });
  }
  return buildListMessage({
    header: 'Treatment Categories',
    body: 'What type of treatment are you looking for?',
    footer: 'Tap a category to browse',
    buttonText: 'Browse Categories',
    rows: catRows
  });
}

/**
 * Build treatment list for a specific category
 */
function getTreatmentsByCategoryMessage(categoryName, services) {
  // 9 treatments + 1 nav row = WhatsApp's 10-row cap. The nav row fixes the
  // dead-end where a patient who picked the wrong category had to scroll up
  // to find the category list again (Ash, v2.1.9).
  const rows = services.slice(0, 9).map((s, i) => ({
    id: `svc_${s.name.toLowerCase().replace(/\s+/g, '_')}`,
    title: s.name,
    description: `${s.price || ''} ${s.duration ? ', ' + s.duration + 'min' : ''}`.trim()
  }));
  rows.push({
    id: 'nav_categories',
    title: '← All Categories',
    description: 'Back to treatment categories'
  });
  return buildListMessage({
    header: categoryName,
    body: `Here are our ${categoryName.toLowerCase()} treatments. Tap one to learn more or book.`,
    footer: `${services.length} option(s)`,
    buttonText: 'View Treatments',
    rows
  });
}

/**
 * Rich booking confirmation card with summary details
 */
function getConfirmationCard({ date, time, treatments, totalDuration, totalPrice, priceIsRange, customerName, customerPhone, clinicName }) {
  const treatmentText = Array.isArray(treatments) ? treatments.join(' + ') : (treatments || 'Not selected');
  const durText = totalDuration ? `⏱️ ${totalDuration} mins` : '';
  const priceText = totalPrice ? `💰 ${totalPrice}${priceIsRange ? ' (final price confirmed at the clinic)' : ''}` : '';
  // Display dates as "Sat, 31 Oct 2026" and times as "21:00hrs" (house format);
  // pass through anything that isn't an ISO date (e.g. 'TBD', natural language)
  let displayDate = date;
  let displayTime = time;
  try {
    const { formatDateStrDisplay, normalizeTimeStr } = require('../utils/date-helpers');
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) displayDate = formatDateStrDisplay(date);
    if (time && /^\d{1,2}:\d{2}/.test(time)) displayTime = `${normalizeTimeStr(time)}hrs`;
  } catch (e) { /* fall back to raw values */ }
  // Name & phone the clinic will use to schedule / call back.
  // Phone always comes from WhatsApp; name from profile or asked later.
  const nameText = customerName ? `👤 ${customerName}` : '';
  const phoneText = customerPhone ? `📱 +${String(customerPhone).replace(/^\+/, '')}` : '';
  const details = [nameText, phoneText, `📅 ${displayDate || 'TBD'}`, `🕐 ${displayTime || 'TBD'}`, `💆 ${treatmentText}`, durText, priceText]
    .filter(Boolean)
    .join('\n');

  return buildQuickReplyButtons({
    body: `✅ *Booking Summary*\n\n${details}\n\nEverything look correct?`,
    footer: clinicName ? `${clinicName}` : 'Tap to confirm',
    buttons: [
      { id: 'confirm_yes', title: '✅ Confirm' },
      { id: 'confirm_change', title: '📝 Edit' },
      { id: 'confirm_cancel', title: '❌ Cancel' }
    ]
  });
}

/**
 * Calendar CTA buttons — links to .ics endpoint for both Android & iPhone
 */
function getCalendarCTAButtons(bookingRef, icsUrl, bodyText) {
  return {
    type: 'interactive',
    interactive: {
      type: 'cta_url',
      // v2.5.37: callers may override the body — the 24h no-tap nudge
      // resends this same button card with its own nudge copy.
      body: { text: bodyText || 'Add this appointment to your calendar so you don\'t forget!' },
      footer: { text: 'Works with Apple, Google & Outlook calendars' },
      action: {
        name: 'cta_url',
        parameters: {
          display_text: '📅 Add to Calendar',
          url: icsUrl
        }
      }
    }
  };
}

module.exports = {
  buildListMessage,
  buildQuickReplyButtons,
  getWelcomeList,
  getBookingConfirmationButtons,
  getYesNoButtons,
  getServiceListMessage,
  getTreatmentInfoButtons,
  getTreatmentInfoCard,
  getEditMenuButtons,
  getDateButtonOptions,
  getTimeSlotButtons,
  getCategoryListMessage,
  getTreatmentsByCategoryMessage,
  getConfirmationCard,
  getCalendarCTAButtons,
  getMultiTreatmentButtons,
  withInteractive
};
