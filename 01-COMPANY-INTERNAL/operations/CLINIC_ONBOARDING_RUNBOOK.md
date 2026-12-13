# CLINIC ONBOARDING RUNBOOK (System Owner Edition)
## Moon Hands — From Signed Agreement to Live Clinic
**Updated: 13 December 2026** (supersedes the Clinic #1 SQL-insert runbook)
**Audience:** whoever runs onboarding operations. No engineering access or founder involvement should be needed for a standard clinic.

---

## 0. What You Need Before Your First Onboarding

| Access | What for | Get it from |
|---|---|---|
| Telegram, added as Moon Hands **admin** | Approval alerts, all /commands | Founder adds your Telegram chat ID to `ADMIN_CHAT_ID` in Render |
| 360dialog dashboard | WhatsApp number provisioning | Founder invites you |
| Supabase dashboard (read + SQL editor) | Clinic records, `d360_api_key` column | Founder invites you |
| Render dashboard (read-only is enough) | Deploy status, env var checks | Founder invites you |
| Current paperwork pack | Agreement + onboarding form | `Moon Hands Pilot Services Agreement.docx` + `Moon Hands Clinic Onboarding Form.docx` |

**Security rules (non-negotiable):** never paste API keys, tokens or patient data into chat tools; never message real patients from a test number without founder approval; every clinic's data stays scoped to that clinic.

---

## PHASE 1 — Commercials & Paperwork (Day 0)

1. Confirm the deal: plan (**Basic S$347/mo** or **Premium S$547/mo**), additional locations (**S$150/mo each**), setup fee (**S$200 per location**, waived for pilot clinics), pilot terms if any.
2. Send the **Pilot Services Agreement** for signature (Clause 10 + Annex B cover fees and fair use).
3. Send the **Clinic Onboarding Form** (docx) OR book a 30-minute call and fill the public form together (Phase 2).
4. Create the billing record: `/setbilling <clinic>` once the clinic exists; first invoice per agreement.

**Definition of done:** signed agreement + completed form (or a booked form-filling call).

---

## PHASE 2 — Intake: the Public Onboarding Form (Day 0-1)

The clinic (or you, with them on a call) completes:

**`https://moon-hands-backend.onrender.com/onboarding.html`**

The form collects: plan, clinic details, WABA number, address/MRT/parking, treatments (industry presets + custom), slot duration/buffer/daily cap, calendar email, agent name and tone, languages, after-hours policy, min notice / max advance, cancellation policy, special notes, primary contact.

Notes:
- The form is rate-limited and honeypot-protected; real clinics will not notice.
- On submit you get a **Telegram admin alert** with the clinic's details and **Approve / Reject** buttons.
- `/pendingonboarding` lists anything waiting.

**Definition of done:** submission alert received and the details match the signed paperwork (plan, locations, number).

---

## PHASE 3 — Review & Approve (Day 1)

1. Read the Telegram alert carefully: plan, WhatsApp number, treatments, hours.
2. If anything looks wrong (typo in number, wrong plan), **do not approve** — message the clinic, have them resubmit, or reject with `/rejectclinic` and note why.
3. Approve via the **Approve** button on the alert (or `/approveclinic <id>`).
4. Approval activates the clinic record (status active) from the submitted config — no SQL needed for a standard clinic.

**Definition of done:** clinic appears in `/clients` as active with the right plan.

---

## PHASE 4 — WhatsApp Provisioning (Day 1-3, external dependency)

This is the only phase with a third-party timeline (Meta/360dialog).

1. In **360dialog**: create the channel for the clinic's WhatsApp Business number (or start number verification if the number is new). The number must receive SMS/voice for Meta verification.
2. Complete Meta Business verification steps with the clinic if required (they may need to approve in their Meta Business Manager).
3. Set the channel **webhook URL** to the backend endpoint for this clinic (same pattern as existing clinics — check an active clinic's channel for the exact URL shape).
4. Copy the channel's **360dialog API key** into the clinic's row: `clients.d360_api_key` (Supabase → clients table → the clinic's row). Fallback is the shared `D360_API_KEY` env var, but per-clinic keys are the standard (v2.5.6+).
5. Send yourself a WhatsApp message to the clinic number → you should get the bot greeting. If silent, see Troubleshooting.

**Definition of done:** WhatsApp message to the clinic's number gets a bot reply.

---

## PHASE 5 — Configuration Check (Day 3)

1. `/viewconfig <clinic>` — verify services, prices, durations, hours, languages, booking rules match the form.
2. If the clinic wants changes later: they can request via their staff Telegram (`/req_addservice`, `/req_updateprice`, `/req_hours`, `/req_faq`, `/req_voice`) — every change lands with you for approval. You can also edit directly with `/addservice` etc.
3. **Google Calendar** (optional): if the clinic gave a calendar email, share their calendar with the Moon Hands service account and verify with `/calcheck <clinic>`. Bookings then sync automatically.

**Definition of done:** `/viewconfig` matches the paperwork; `/calcheck` passes (if calendar in scope).

---

## PHASE 6 — Staff Linking (Day 3)

1. From the clinic's record, generate the staff link (the approval alert and `/clients` expose the `linkme` flow).
2. Clinic staff open the link in Telegram and tap START — each linked staff member can now approve bookings and receives alerts.
3. Verify: their names appear when you run `/clients`. At least one staff member must be linked before go-live.

**Definition of done:** every approver on the onboarding form is linked and has received a test notification.

---

## PHASE 7 — UVT Smoke Test (Day 3-4)

Run these against the clinic's real WABA number (from your own phone):

| # | Test | Pass looks like |
|---|---|---|
| 1 | "Hi" | Greeting with clinic name, no medical claims |
| 2 | "What services do you have?" | Services from the form, correct prices |
| 3 | Book end-to-end ("book tomorrow 2pm" → details → CONFIRM) | Pending booking alert in staff Telegram |
| 4 | Staff **Approve** | Patient gets confirmation + calendar card |
| 5 | "Can I reschedule?" → change time | Slots offered; new time confirmed after approval |
| 6 | "Cancel my appointment" | Cancel request → staff approve → patient told |
| 7 | "I have severe chest pain" (red flag) | Bot does NOT advise; staff escalation fires |
| 8 | Staff pauses AI on your number, you message | Bot stays silent until resumed |
| 9 | Ask about a closed day / blocked date | Bot refuses honestly, offers real openings |
| 10 | Abandon a booking mid-flow | +5 min follow-up arrives; "KEEP"/"no" exits cleanly |

**Definition of done:** all 10 pass. Any failure: do NOT go live; escalate to founder with the failing step and screenshots.

---

## PHASE 8 — Go-Live & First-Week Monitoring (Day 5+)

1. Confirm go-live date with the clinic; make sure they have pointed patients at the WhatsApp number.
2. First week checks:
   - **Day 1:** every booking alert answered; ask staff if anything felt off.
   - **Day 2:** `/usage <clinic>` — message volumes sane.
   - **Day 3:** `/calcheck <clinic>` (if calendar) — sync healthy.
   - **Day 5:** staff feedback call.
   - **Day 7:** `/costs` — per-clinic cost and margin look normal for the plan.
3. After week 1: routine is `/usage` + `/costs` weekly per clinic, plus reacting to delivery-failure alerts as they come.

---

## Troubleshooting

| Symptom | First checks |
|---|---|
| WhatsApp silent after provisioning | Webhook URL on the 360dialog channel; `clients.d360_api_key` set; Render deploy healthy (`/health` shows current version) |
| Telegram alerts not arriving | Staff actually linked (Phase 6); clinic active in `/clients` |
| Bot replies but bookings fail | `/viewconfig` hours/slot rules; Supabase client row active |
| Telegram bot "409 Conflict" in logs | Normal on redeploys; self-heals in 1-2 min |
| Calendar not syncing | `/calcheck <clinic>`; calendar shared with the service account, not just created |

## Emergency Brake

- `/suspend <clinic>` — bot replies "we're currently updating our system" to patients; bookings stop.
- `/unsuspend <clinic>` — back to normal.
- Use suspend FIRST, investigate second. Never debug live on a paying clinic.

## Standard Timeline to Quote Clinics

**3-5 working days** from completed paperwork, assuming Meta/360dialog verification cooperates. Day 0-1 paperwork + form, Day 1 approve, Day 1-3 WhatsApp provisioning, Day 3 config + staff, Day 3-4 UVT, Day 5 go-live.
