/**
 * Moon Hands — Outbound Text Polish (v2.5.33, Ash directive 17 Nov 2026)
 *
 * Em-dashes (—) are the #1 "you are talking to a bot" tell in WhatsApp
 * messages. Sophia must never send one. This module is applied at EVERY
 * patient-facing send choke point (webhook replies, reminders, waitlist
 * offers), so the rule holds for static templates AND LLM-generated text
 * regardless of which code path produced it.
 *
 * Rules:
 *   ", " and unspaced ", "  → ", " with spacing repaired
 *   spaced en-dash ", "     → ", " (numeric ranges like "9–5" untouched)
 *   cleanups: ", ," → ",", ". ," → ". ", trailing/leading commas fixed
 */

function polishPatientText(text) {
  if (typeof text !== 'string' || !text) return text;
  let t = text
    .replace(/[ \t]*—[ \t]*/g, ', ')   // em-dash, spaced or not -> comma (never eats newlines)
    .replace(/[ \t]+–[ \t]+/g, ' - '); // spaced en-dash -> hyphen (time ranges stay unambiguous)
  t = t
    .replace(/,\s*,+/g, ',')            // ", ," -> ","
    .replace(/([.!?])\s*,\s*/g, '$1 ')  // "word! , next" -> "word! next"
    .replace(/,[ \t]*\n/g, '.\n')       // comma dangling at line end -> period
    .replace(/,\s*$/g, '.')             // comma dangling at string end -> period
    .replace(/(^|\n),\s*/g, '$1');      // leading comma (string or line) -> drop
  return t;
}

// Interactive payloads carry patient-visible text in body.text, header.text,
// footer.text, button titles, list row titles/descriptions. Walk the known
// text-bearing keys only — ids, URLs and callback payloads are untouched.
const INTERACTIVE_TEXT_KEYS = new Set(['text', 'title', 'description', 'label', 'display_text']);

function polishInteractivePayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node && typeof node === 'object') {
      for (const k of Object.keys(node)) {
        const v = node[k];
        if (typeof v === 'string' && INTERACTIVE_TEXT_KEYS.has(k)) {
          node[k] = polishPatientText(v);
        } else if (v && typeof v === 'object') {
          walk(v);
        }
      }
    }
  };
  walk(payload);
  return payload;
}

module.exports = { polishPatientText, polishInteractivePayload };
