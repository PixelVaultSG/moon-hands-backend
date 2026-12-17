/**
 * Moon Hands - Telegram Admin Bot (SECURED)
 * 
 * SECURITY BUILT-IN:
 * - Admin-only access (rejects all non-admin users)
 * - Rate limiting (per-user cooldown + flood protection)
 * - Input sanitization (HTML/script stripping)
 * - Command injection detection
 * - Audit logging of all commands
 * 
 * NEVER compromise on security. $80K lesson.
 */

// Global unhandled rejection protection — prevents server crashes
process.on('unhandledRejection', (reason, promise) => {
  console.error('[TELEGRAM] Unhandled Rejection at:', promise, 'reason:', reason);
  // Log but don't crash — the bot keeps running
});
process.on('uncaughtException', (err) => {
  console.error('[TELEGRAM] Uncaught Exception:', err.message);
  // Don't exit — webhook server must stay alive
});

require('dotenv').config();
const { Telegraf } = require('telegraf');
const commands = require('./commands');
const { RateLimiter, sanitizeInput, processIncomingMessage } = require('../middleware/security');

const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN);
const ADMIN_CHAT_ID = process.env.TELEGRAM_ADMIN_CHAT_ID;

// v2.2.9: this module previously exported NOTHING — jobs doing
// require('../telegram/bot').bot got undefined and crashed at send time
// (daily summary, attendance checks, weekly-loop reports never sent).
module.exports = { bot, getBotTelemetry, getCommandLog };

// ─── SECURITY LAYER ──────────────────────────────────────────────

const rateLimiter = new RateLimiter();

// Track command attempts for audit
const commandLog = [];

// v2.5.2: polling telemetry — surfaced via /health so a deaf bot is VISIBLE
// remotely instead of looking green. (2026-11-12: all 3 onboarding buttons
// dead for hours while /health said ok.)
const botTelemetry = {
  pollingState: 'boot',        // boot | booting | polling | restarting | dead
  lastUpdateAt: null,          // last Telegram update that REACHED this process
  lastPollingError: null,      // { message, code, at }
  relaunchCount: 0,
  bootedAt: new Date().toISOString(),
  lastStateChangeAt: new Date().toISOString()
};
function setPollingState(state) {
  botTelemetry.pollingState = state;
  botTelemetry.lastStateChangeAt = new Date().toISOString();
}
function getBotTelemetry() { return { ...botTelemetry }; }

// v2.5.7: command audit log surfaced via /trace (auth-gated) — remote scenario
// verification without Telegram access. Admin userIds/commands only, no secrets.
function getCommandLog(limit = 50) { return commandLog.slice(-limit).reverse(); }

function auditCommand(userId, command, success, reason = null) {
  const entry = {
    userId,
    command,
    success,
    reason,
    timestamp: new Date().toISOString()
  };
  commandLog.push(entry);
  // Keep last 1000 entries
  if (commandLog.length > 1000) commandLog.shift();
  
  if (!success) {
    console.warn(`[AUDIT] BLOCKED command "${command}" from user ${userId}: ${reason}`);
  }
}

// ─── AUTH + SECURITY MIDDLEWARE ──────────────────────────────────

// ─── ACCESS CONTROL ──────────────────────────────────────────────
// Two user classes:
//   ADMIN (ADMIN_CHAT_ID)     → full access, changes apply instantly
//   CLINIC STAFF (linked via telegram_chat_ids) → clinic menu, booking
//     approvals, patient pause/resume, and change REQUESTS (need admin approval)
//   EVERYONE ELSE             → rejected

const linkedChatCache = new Map(); // chatId → { linked: boolean, at: timestamp }
const LINKED_CACHE_TTL = 5 * 60 * 1000;

async function isLinkedClinicChat(chatId) {
  const cached = linkedChatCache.get(chatId);
  if (cached && Date.now() - cached.at < LINKED_CACHE_TTL) return cached.linked;
  let linked = false;
  try {
    const { supabase } = require('../supabase/client');
    const { data } = await supabase
      .from('clients')
      .select('id')
      .contains('telegram_chat_ids', [chatId])
      .limit(1);
    linked = !!(data && data.length > 0);
  } catch (err) {
    console.error('[SECURITY] linked-chat check failed:', err.message);
  }
  linkedChatCache.set(chatId, { linked, at: Date.now() });
  return linked;
}

function isAdmin(ctx) {
  return ctx.from && ctx.from.id.toString() === ADMIN_CHAT_ID;
}

// Guard for admin-only commands/callbacks (clinic staff get a polite refusal)
function adminOnly(ctx) {
  if (isAdmin(ctx)) return true;
  ctx.reply('🔒 This area is for Moon Hands admin only.').catch(() => {});
  return false;
}

// v2.5.2: telemetry tap — FIRST middleware: every update that REACHES this
// process bumps lastUpdateAt. If buttons ever go quiet again, /health.bot
// instantly discriminates "updates not arriving" from "handler broken".
bot.use(async (ctx, next) => {
  botTelemetry.lastUpdateAt = new Date().toISOString();
  return next();
});

bot.use(async (ctx, next) => {
  // Layer 1: Allow admin + linked clinic staff; reject everyone else
  if (ctx.from && !isAdmin(ctx)) {
    const linked = await isLinkedClinicChat(ctx.chat?.id ?? ctx.from.id);
    const isStartLinking = ctx.message?.text?.startsWith('/start'); // allow linking flow
    if (!linked && !isStartLinking) {
      console.warn(`[SECURITY] Unauthorized access attempt from ${ctx.from.id} (${ctx.from.username || 'unknown'})`);
      return ctx.reply('\ud83d\udeab Unauthorized. This bot is private. Access logged.');
    }
  }
  
  // Layer 2: Rate limiting (flood protection)
  const rateCheck = rateLimiter.checkTelegram(ctx.from.id);
  if (!rateCheck.allowed) {
    const msg = rateCheck.level === 'flood' 
      ? '\ud83d\udea8 Flood detected. You are temporarily blocked for 5 minutes.'
      : `\u23f1\ufe0f Too fast. Wait ${rateCheck.retryAfter} seconds.`;
    auditCommand(ctx.from.id, ctx.message?.text || 'unknown', false, 'RATE_LIMITED');
    return ctx.reply(msg);
  }
  
  // Layer 3: Input sanitization on all text
  if (ctx.message && ctx.message.text) {
    const original = ctx.message.text;
    const sanitized = sanitizeInput(original);
    
    // Check for injection in commands
    if (original !== sanitized) {
      console.warn(`[SECURITY] Input sanitized for user ${ctx.from.id}: "${original}" → "${sanitized}"`);
    }
    
    // Check for prompt injection patterns
    const injectionCheck = processIncomingMessage(original);
    if (injectionCheck.blocked) {
      auditCommand(ctx.from.id, original, false, `INJECTION:${injectionCheck.reason}`);
      console.error(`[SECURITY] INJECTION ATTEMPT from admin ${ctx.from.id}: ${injectionCheck.reason}`);
      return ctx.reply('\ud83d\udea8 Security alert: Injection pattern detected. Command blocked and logged.');
    }
    
    // Replace with sanitized version
    ctx.message.text = sanitized;
  }
  
  return next();
});

// ─── INLINE KEYBOARD MENU ────────────────────────────────────────

const { Markup } = require('telegraf');

// Main menu layout — global actions only. Clinic-specific actions
// (Add Service, Update Price, Hours, FAQ, Voice, Config, Usage,
// Pause/Resume) live BEHIND a clinic pick: admin chooses the clinic
// first, then gets that clinic's action menu (see clinicdash: handler).
// NOTE: the admin dashboard keyboard is built dynamically by
// adminMainMenu() below — global actions + one button per clinic.
// (Clinic edit actions were removed from the top-level menu: admin
//  picks the clinic FIRST, then sees that clinic's action menu.)

// Admin entry screen: "Which clinic do you want to check/edit?"
// Dynamic keyboard = global actions + one button per clinic.
async function adminMainMenu(ctx, edit = false) {
  const { supabase } = require('../supabase/client');
  const { data: clients } = await supabase
    .from('clients')
    .select('slug, name, status')
    .order('created_at', { ascending: true });

  const buttons = [
    [
      Markup.button.callback('📊 Status', 'menu_health'),
      Markup.button.callback('🏥 Clinics', 'menu_clients'),
      Markup.button.callback('🛡 Security', 'menu_security'),
    ],
    [
      Markup.button.callback('💰 Billing', 'menu_billing'),
      Markup.button.callback('📈 Usage', 'menu_usage'),
      Markup.button.callback('🆕 Onboarding', 'menu_onboarding'),
    ],
    [Markup.button.callback('❓ Full Command List', 'menu_help')],
  ];

  if (clients && clients.length > 0) {
    for (const c of clients) {
      const statusEmoji = c.status === 'active' ? '✅' : c.status === 'paused' ? '⏸' : '⚡';
      buttons.push([Markup.button.callback(`${statusEmoji} ${c.name}`, `clinicdash:${c.slug}`)]);
    }
  }

  const text = `📱 Moon Hands Admin\n\nWhich clinic do you want to check/edit? Tap a clinic below to manage it.`;
  const keyboard = Markup.inlineKeyboard(buttons);
  if (edit) {
    try {
      return await ctx.editMessageText(text, keyboard);
    } catch {
      return await ctx.reply(text, keyboard);
    }
  }
  return await ctx.reply(text, keyboard);
}

// Per-clinic action dashboard — shown AFTER the admin picks a clinic.
// All edit actions (Add Service, Update Price, etc.) hang off this menu,
// pre-scoped to the chosen clinic via act:<action>:<slug> callbacks.
async function showClinicDashboard(ctx, slug, edit = true) {
  const { supabase } = require('../supabase/client');
  const { data: clinic } = await supabase
    .from('clients')
    .select('name, status')
    .eq('slug', slug)
    .single();

  const name = clinic?.name || slug;
  const cb = Markup.button.callback;
  const buttons = [
    [cb('⚙️ View Config', `act:viewconfig:${slug}`), cb('📈 Usage', `act:usage:${slug}`)],
    [cb('➕ Add Service', `act:addservice:${slug}`), cb('💰 Update Price', `act:updateprice:${slug}`)],
    [cb('🕐 Update Hours', `act:updatehours:${slug}`), cb('❓ Add FAQ', `act:addfaq:${slug}`)],
    [cb('🎤 Voice', `act:voice:${slug}`)],
    [cb('⏸ Pause AI', `act:pause:${slug}`), cb('▶️ Resume AI', `act:resume:${slug}`)],
    [cb('⏹ Suspend', `act:suspend:${slug}`), cb('▶️ Unsuspend', `act:unsuspend:${slug}`)],
    [cb('🔙 Back to Clinics', 'menu_main')],
  ];

  const text = `🏥 *${name}*\nStatus: ${clinic?.status || 'unknown'}\n\nWhat do you want to do with this clinic?`;
  const keyboard = Markup.inlineKeyboard(buttons);
  if (edit) {
    try {
      return await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
    } catch {
      return await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
    }
  }
  return await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
}

// Back button for sub-menus
const BACK_TO_MENU = Markup.inlineKeyboard([
  [Markup.button.callback('🔙 Back to Menu', 'menu_main')],
]);

// ─── COMBINED /START — ADMIN vs CLINIC STAFF ────────────────────
//
// DUAL-MODE: This bot serves both Moon Hands admin (Ash) and
// clinic staff. The same /start command shows the right view
// based on who's using it.
//
// Admin (ADMIN_CHAT_ID)        → Inline admin menu (business owner view)
// Clinic staff (/start GLOW001) → Reply quick menu (clinic admin view)

bot.start(safeHandler('/start', async (ctx) => {
  const chatId = ctx.chat.id;
  const name = ctx.from.first_name || 'there';

  // ── MODE 1: ADMIN ──
  if (chatId.toString() === ADMIN_CHAT_ID) {
    auditCommand(ctx.from.id, '/start', true);
    await ctx.reply(`Moon Hands Admin Bot\n\nWelcome back, boss.`);
    await adminMainMenu(ctx);
    return;
  }

  // ── MODE 2: CLINIC STAFF ──
  // Clinic staff linking via /start GLOW001
  const startParam = ctx.payload; // e.g., "GLOW001" from /start GLOW001
  const { linkChatToClinic } = require('./multi-clinic-sender');
  const { supabase } = require('../supabase/client');

  // Check if this chat is already linked to any clinic
  const { data: linkedClinics } = await supabase
    .from('clients')
    .select('id, name, telegram_chat_ids')
    .contains('telegram_chat_ids', [chatId]);

  // If linked to exactly 1 clinic → show quick menu
  if (linkedClinics && linkedClinics.length === 1 && !startParam) {
    await ctx.reply(
      `👋 Welcome back, ${name}!\n\n` +
      `You're linked to *${linkedClinics[0].name}*.`,
      { parse_mode: 'Markdown', reply_markup: QUICK_MENU_KEYBOARD }
    );
    return;
  }

  // If linked to multiple clinics → ask which one
  if (linkedClinics && linkedClinics.length > 1 && !startParam) {
    const keyboard = linkedClinics.map(c => [{ text: c.name, callback_data: `select_clinic:${c.id}` }]);
    await ctx.reply(
      `👋 Welcome back, ${name}!\n\n` +
      `You're linked to multiple clinics. Which one?`,
      { reply_markup: { inline_keyboard: keyboard } }
    );
    return;
  }

  // New user with start parameter (invite code or clinic UUID)
  if (startParam) {
    // 1) Try one-time invite code first (e.g. from clinic-invite system)
    const { redeemInviteCode } = require('./clinic-invite');
    let result = await redeemInviteCode(startParam, chatId);
    // 2) Fall back to direct clinic UUID (admin-issued linking link)
    if (!result.success) {
      result = await linkChatToClinic(chatId, startParam);
    }
    if (result.success) {
      await ctx.reply(
        `👋 Welcome, ${name}!\n\n` +
        `You're now linked to *${result.clinicName}*.\n\n` +
        `You'll receive booking notifications and alerts for this clinic.`,
        { parse_mode: 'Markdown', reply_markup: QUICK_MENU_KEYBOARD }
      );
    } else {
      await ctx.reply(
        `❌ Could not link to clinic: ${result.error}\n\n` +
        `Please contact Pixel Vault support.`,
        { parse_mode: 'Markdown' }
      );
    }
    return;
  }

  // New user without start parameter — do NOT list clinics.
  // Previously this showed every clinic with one-tap self-linking buttons:
  // any stranger who found the bot could attach themselves to any clinic
  // and receive its bookings/alerts. Linking requires an invite code or
  // an admin-issued linking link — never self-service.
  await ctx.reply(
    `👋 Welcome to Moon Hands, ${name}!\n\n` +
    `This bot is for clinic staff. To link your Telegram to your clinic, ` +
    `please use the linking link from your clinic manager or Moon Hands admin.`,
  );
}));

// ─── COMBINED /MENU — ADMIN vs CLINIC STAFF ─────────────────────

bot.command('menu', safeHandler('/menu', async (ctx) => {
  const chatId = ctx.chat.id;

  // ── MODE 1: ADMIN ──
  if (chatId.toString() === ADMIN_CHAT_ID) {
    await adminMainMenu(ctx);
    return;
  }

  // ── MODE 2: CLINIC STAFF ──
  await ctx.reply(
    '📱 *Moon Hands Quick Menu*\n\n' +
    'Tap any button to manage your clinics.',
    {
      parse_mode: 'Markdown',
      reply_markup: QUICK_MENU_KEYBOARD
    }
  );
}));

// ─── CALLBACK HANDLERS ───────────────────────────────────────────

// Helper: extract slug from the last message or prompt user
async function getSlug(ctx) {
  // Try to get slug from user's last /clients view or prompt
  // For now, show a message asking them to type the clinic slug
  return null;
}

// Dashboard callbacks
bot.action('menu_main', safeHandler('menu_main', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  await adminMainMenu(ctx, true);
}));

// Admin picked a clinic → show that clinic's action dashboard
bot.action(/^clinicdash:(.+)$/, safeHandler('clinicdash', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  await showClinicDashboard(ctx, ctx.match[1], true);
}));

bot.action('menu_health', safeHandler('menu_health', async (ctx) => {
  await ctx.answerCbQuery('Checking status...');
  await commands.handleHealth(ctx);
}));

bot.action('menu_clients', safeHandler('menu_clients', async (ctx) => {
  await ctx.answerCbQuery('Loading clinics...');
  await commands.handleClients(ctx);
}));

bot.action('menu_usage', safeHandler('menu_usage', async (ctx) => {
  await ctx.answerCbQuery();
  await showClinicPicker(ctx, 'usage');
}));

bot.action('menu_billing', safeHandler('menu_billing', async (ctx) => {
  await ctx.answerCbQuery('Loading billing...');
  await commands.handleBilling(ctx);
}));

bot.action('menu_viewconfig', safeHandler('menu_viewconfig', async (ctx) => {
  await ctx.answerCbQuery();
  await showClinicPicker(ctx, 'viewconfig');
}));

bot.action('menu_security', safeHandler('menu_security', async (ctx) => {
  await ctx.answerCbQuery('Checking security...');
  await commands.handleSecurity(ctx);
}));

bot.action('menu_help', safeHandler('menu_help', async (ctx) => {
  await ctx.answerCbQuery('Loading help...');
  await commands.handleHelp(ctx);
}));

bot.action('menu_onboarding', safeHandler('menu_onboarding', async (ctx) => {
  await ctx.answerCbQuery('Loading onboarding...');
  const { handlePendingOnboarding } = require('./commands/onboarding-approvals');
  await handlePendingOnboarding(ctx);
}));

// Service management callbacks — these need slug + params, so show instruction
// ─── CLINIC-FIRST ACTION FLOW ────────────────────────────────────
// Every admin action (Add Service, Update Price, Hours, FAQ, Voice,
// View Config, Usage, Pause, Resume) requires choosing a clinic FIRST.
// Flow: tap action → clinic picker → action executes for that clinic
// with the slug already pre-filled. No more hardcoded 'pixelvault'.

const ACTION_LABELS = {
  addservice: '➕ Add Service',
  updateprice: '💰 Update Price',
  updatehours: '🕐 Update Hours',
  addfaq: '❓ Add FAQ',
  voice: '🎤 Update Brand Voice',
  viewconfig: '⚙️ View Config',
  usage: '📈 Usage',
  pause: '⏸ Pause AI',
  resume: '▶️ Resume AI',
  suspend: '⏹ Suspend',
  unsuspend: '▶️ Unsuspend',
};

async function showClinicPicker(ctx, action) {
  const { supabase } = require('../supabase/client');
  const { data: clients, error } = await supabase
    .from('clients')
    .select('slug, name, status')
    .order('created_at', { ascending: true });

  if (error || !clients || clients.length === 0) {
    return ctx.reply('❌ No clinics found.', BACK_TO_MENU);
  }

  const label = ACTION_LABELS[action] || action;
  const buttons = clients.map(c => {
    const statusEmoji = c.status === 'active' ? '✅' : c.status === 'paused' ? '⏸' : '⚡';
    return [Markup.button.callback(`${statusEmoji} ${c.name}`, `act:${action}:${c.slug}`)];
  });
  buttons.push([Markup.button.callback('🔙 Back to Menu', 'menu_main')]);

  await ctx.reply(
    `${label}\n\nWhich clinic?`,
    Markup.inlineKeyboard(buttons)
  );
}

// Executes the chosen action for the chosen clinic
bot.action(/^act:(\w+):(.+)$/, safeHandler('act', async (ctx) => {
  const action = ctx.match[1];
  const slug = ctx.match[2];
  await ctx.answerCbQuery(`${ACTION_LABELS[action] || action} → ${slug}`);

  switch (action) {
    case 'viewconfig': return commands.handleViewConfig(ctx, slug);
    case 'usage': return commands.handleUsage(ctx, slug);
    case 'pause': return commands.handlePause(ctx, slug);
    case 'resume': return commands.handleResume(ctx, slug);
    case 'addservice':
      return ctx.reply(
        `➕ Add Service to *${slug}*\n\nType:\n/addservice ${slug} "Service Name" $price durationMin\n\nExamples:\n/addservice ${slug} "HIFU Treatment" $350 60\n/addservice ${slug} "Consultation" "$50-$100" 60\n\n💡 Price can be a fixed amount ($350) or a range ("$50-$100"), quote the range.`,
        Markup.inlineKeyboard([[Markup.button.callback(`🔙 Back to ${slug}`, `clinicdash:${slug}`)]])
      );
    case 'updateprice':
      return ctx.reply(
        `💰 Update Price for *${slug}*\n\nType:\n/updateprice ${slug} "Service Name" $newPrice\n\nExamples:\n/updateprice ${slug} "HIFU Treatment" $299\n/updateprice ${slug} "Consultation" "$50-$100"\n\n💡 Ranges are supported, quote them: "$50-$100".`,
        Markup.inlineKeyboard([[Markup.button.callback(`🔙 Back to ${slug}`, `clinicdash:${slug}`)]])
      );
    case 'updatehours':
      return ctx.reply(
        `🕐 Update Hours for *${slug}*\n\nType:\n/updatehours ${slug} <day> HH:MM HH:MM\n\nExample:\n/updatehours ${slug} Saturday 09:00 17:00`,
        BACK_TO_MENU
      );
    case 'addfaq':
      return ctx.reply(
        `❓ Add FAQ for *${slug}*\n\nType:\n/addfaq ${slug} "Question?" | "Answer"\n\nExample:\n/addfaq ${slug} "Parking available?" | "Free parking at rear"`,
        BACK_TO_MENU
      );
    case 'voice':
      return ctx.reply(
        `🎤 Update Brand Voice for *${slug}*\n\nType:\n/updatevoice ${slug} <field> <value>\n\nFields: name, greeting, tone, enthusiasm, notes\n\nExample:\n/updatevoice ${slug} greeting "Welcome to Glow!"`,
        BACK_TO_MENU
      );
    case 'suspend':
      return commands.handleSuspend(ctx, slug);
    case 'unsuspend':
      return commands.handleUnsuspend(ctx, slug);
    default:
      return ctx.reply('⚠️ Unknown action.', BACK_TO_MENU);
  }
}));

bot.action('menu_addservice', safeHandler('menu_addservice', async (ctx) => {
  await ctx.answerCbQuery();
  await showClinicPicker(ctx, 'addservice');
}));

bot.action('menu_updateprice', safeHandler('menu_updateprice', async (ctx) => {
  await ctx.answerCbQuery();
  await showClinicPicker(ctx, 'updateprice');
}));

bot.action('menu_updatehours', safeHandler('menu_updatehours', async (ctx) => {
  await ctx.answerCbQuery();
  await showClinicPicker(ctx, 'updatehours');
}));

bot.action('menu_addfaq', safeHandler('menu_addfaq', async (ctx) => {
  await ctx.answerCbQuery();
  await showClinicPicker(ctx, 'addfaq');
}));

bot.action('menu_voice', safeHandler('menu_voice', async (ctx) => {
  await ctx.answerCbQuery();
  await showClinicPicker(ctx, 'voice');
}));

bot.action('menu_pause', safeHandler('menu_pause', async (ctx) => {
  await ctx.answerCbQuery();
  await showClinicPicker(ctx, 'pause');
}));

bot.action('menu_resume', safeHandler('menu_resume', async (ctx) => {
  await ctx.answerCbQuery();
  await showClinicPicker(ctx, 'resume');
}));

// ─── BOOKING APPROVAL INLINE BUTTONS ─────────────────────────────
// Approve/Reject buttons from booking notification messages

bot.action(/^approve_(.+)$/, safeHandler('approve_btn', async (ctx) => {
  const apptId = ctx.match[1];
  console.log(`[TELEGRAM] Approve button clicked for appointment ${apptId} by user ${ctx.from.id} in chat ${ctx.chat.id}`);

  // v2.3.3 (Feedback 3): ack FIRST — the DB+GCal+WhatsApp work below can
  // exceed Telegram's callback timeout, and an unacked callback is what
  // triggers the webhook redelivery that double-fired the patient message.
  await ctx.answerCbQuery('⏳ Processing…').catch(() => {});

  const { handleApproveById } = require('./commands/approvals');
  const result = await handleApproveById(apptId, ctx.chat.id);

  if (result.success) {
    // Markup removal may fail on redelivery (already edited) — never throw.
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    const notifyLine = result.patientNotified ? '✓ Patient notified' : '⚠️ Patient NOT notified, send confirmation manually';
    // v2.4.0: NEVER stay silent on calendar-sync failure — the old ''
    // meant Ash approved a booking that never reached Google Calendar and
    // nobody knew (prod bug, Nov 7).
    // v2.5.44: include the Google-side reason when we have it (was stranded
    // in Render console logs on 17 Dec).
    const calLine = result.calendarSynced
      ? '\n✓ Google Calendar synced'
      : `\n⚠️ Google Calendar NOT synced${result.calendarError ? ` (${result.calendarError})` : ''}, add the event to the clinic calendar manually`;
    const overlapLines = (result.overlaps && result.overlaps.length > 0)
      ? '\n\n⚠️ OVERLAP WARNING, this slot now overlaps:\n' + result.overlaps.map(o => `• ${o.time}, ${o.name} (${o.status})`).join('\n') + '\nSuggest an alternative time for this booking.'
      : '';
    await ctx.reply(`✅ Booking approved for ${result.patientName}\n📅 ${result.displayDate || result.date} at ${result.displayTime || result.time}\n🩺 ${result.treatment}\n${notifyLine}${calLine}${overlapLines}`);
  } else if (result.alreadyProcessed) {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx.reply(`ℹ️ ${result.patientName ? `${result.patientName} — ` : ''}${result.error}. No action taken.`);
  } else {
    console.error(`[TELEGRAM] Approve failed for ${apptId}: ${result.error}`);
    await ctx.reply(`❌ Failed to approve booking: ${result.error}`);
  }
}));

bot.action(/^reject_(.+)$/, safeHandler('reject_btn', async (ctx) => {
  const apptId = ctx.match[1];
  console.log(`[TELEGRAM] Reject button clicked for appointment ${apptId} by user ${ctx.from.id} in chat ${ctx.chat.id}`);

  // v2.3.3 (Feedback 3): ack FIRST — see approve handler.
  await ctx.answerCbQuery('⏳ Processing…').catch(() => {});

  const { handleRejectById } = require('./commands/approvals');
  const result = await handleRejectById(apptId, ctx.chat.id);

  if (result.success) {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    const notifyLine = result.patientNotified ? '✓ Patient notified' : '⚠️ Patient NOT notified, inform them manually';
    await ctx.reply(`❌ Booking rejected for ${result.patientName}\n📅 ${result.displayDate || result.date} at ${result.displayTime || result.time}\n🩺 ${result.treatment}\n${notifyLine}`);
  } else if (result.alreadyProcessed) {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx.reply(`ℹ️ ${result.patientName ? `${result.patientName} — ` : ''}${result.error}. No action taken.`);
  } else {
    console.error(`[TELEGRAM] Reject failed for ${apptId}: ${result.error}`);
    await ctx.reply(`❌ Failed to reject booking: ${result.error}`);
  }
}));

// ─── CLINIC CANCEL CONFIRMED BOOKING ─────────────────────────────
// Two-step: 🗑 Cancel button asks for confirmation, then executes.

bot.action(/^cancelreq_(.+)$/, safeHandler('cancelreq_btn', async (ctx) => {
  const apptId = ctx.match[1];
  await ctx.answerCbQuery();
  await ctx.reply('⚠️ Cancel this booking? The patient will be notified on WhatsApp.', {
    reply_markup: { inline_keyboard: [[
      { text: '✅ Yes, cancel & notify patient', callback_data: `cancelgo_${apptId}` },
      { text: '↩️ No, keep it', callback_data: `cancelno_${apptId}` }
    ]] }
  });
}));

bot.action(/^cancelgo_(.+)$/, safeHandler('cancelgo_btn', async (ctx) => {
  const apptId = ctx.match[1];
  // v2.3.3: ack first, and clear the Yes/No confirm buttons afterwards so a
  // redelivery or second tap can't re-fire the cancel.
  await ctx.answerCbQuery('⏳ Processing…').catch(() => {});
  const { handleCancelById } = require('./commands/approvals');
  const result = await handleCancelById(apptId, ctx.chat.id);
  if (result.success) {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    const notifyLine = result.patientNotified ? '✓ Patient notified on WhatsApp' : '⚠️ Patient NOT notified, inform them manually';
    // v2.4.0: a failed calendar delete leaves a STALE event on the clinic
    // calendar — say so, or the slot looks blocked forever.
    const calLine = result.calendarDeleted
      ? '\n✓ Google Calendar event removed'
      : '\n⚠️ Google Calendar event NOT removed, delete it from the clinic calendar manually';
    await ctx.reply(`🗑 Booking cancelled for ${result.patientName}\n📅 ${result.date} at ${result.time}\n🩺 ${result.treatment}\n${notifyLine}${calLine}`);
  } else {
    await ctx.reply(`❌ Failed to cancel booking: ${result.error}`);
  }
}));

bot.action(/^cancelno_(.+)$/, safeHandler('cancelno_btn', async (ctx) => {
  await ctx.answerCbQuery('Cancellation aborted');
}));

// ─── ONBOARDING APPROVAL INLINE BUTTONS ──────────────────────────
// Approve/Reject buttons from onboarding notification messages

bot.action(/^onboarding_approve:([0-9a-fA-F-]{4,36})$/, safeHandler('onboarding_approve_btn', async (ctx) => {
  const submissionId = ctx.match[1];
  console.log(`[TELEGRAM] Onboarding approve button clicked for submission ${submissionId}`);

  if (!adminOnly(ctx)) return;

  const { handleApproveClinic } = require('./commands/onboarding-approvals');
  // v2.5.3: pass the id EXPLICITLY — the old ctx.message mock was a silent
  // no-op (telegraf Context.message is a getter-only prototype accessor), so
  // the handler read undefined.text and safeHandler replied "Command failed".
  // The buttons had never worked (Ash UVT 2026-11-13).
  // v2.5.1: only toast success + strip the keyboard when the approval
  // ACTUALLY succeeded — previously both fired unconditionally, so a failed
  // approve looked identical to a real one (Ash UVT 2026-11-13).
  const ok = await handleApproveClinic(ctx, submissionId);
  if (ok === true) {
    await ctx.answerCbQuery('✅ Approved');
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
  } else {
    await ctx.answerCbQuery('⚠️ Approval did not complete, see message above').catch(() => {});
  }
}));

bot.action(/^onboarding_reject:([0-9a-fA-F-]{4,36})$/, safeHandler('onboarding_reject_btn', async (ctx) => {
  const submissionId = ctx.match[1];
  console.log(`[TELEGRAM] Onboarding reject button clicked for submission ${submissionId}`);

  if (!adminOnly(ctx)) return;

  const { handleRejectClinic } = require('./commands/onboarding-approvals');
  // v2.5.3: explicit id, no ctx.message mock (getter-only — see approve above).
  const ok = await handleRejectClinic(ctx, submissionId);
  if (ok === true) {
    await ctx.answerCbQuery('❌ Rejected');
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
  } else {
    await ctx.answerCbQuery('⚠️ Reject did not complete, see message above').catch(() => {});
  }
}));

// ─── DOCTOR CALLBACK BUTTONS (MADS) ──────────────────────────────
// One-tap complete/cancel on callback request notifications.
// Permission is enforced inside the core fns via resolveCallerClinic —
// staff can only touch their own clinic's callbacks.

bot.action(/^cbdone:([0-9a-f]{8})$/, safeHandler('cbdone_btn', async (ctx) => {
  const { completeCallbackByRef } = require('./commands/callbacks');
  const result = await completeCallbackByRef(ctx.match[1], ctx.chat.id);
  await ctx.answerCbQuery(result.ok ? '✅ Marked complete' : 'Could not complete');
  if (result.ok) {
    const original = ctx.callbackQuery.message?.text || '';
    await ctx.editMessageText(`${original}\n\n✅ COMPLETED, ${ctx.from.first_name || 'staff'}`).catch(() => {});
  } else {
    await ctx.reply(result.message, { parse_mode: 'Markdown' });
  }
}));

bot.action(/^cbcancel:([0-9a-f]{8})$/, safeHandler('cbcancel_btn', async (ctx) => {
  const { cancelCallbackByRef } = require('./commands/callbacks');
  const result = await cancelCallbackByRef(ctx.match[1], ctx.chat.id);
  await ctx.answerCbQuery(result.ok ? '🚫 Cancelled' : 'Could not cancel');
  if (result.ok) {
    const original = ctx.callbackQuery.message?.text || '';
    await ctx.editMessageText(`${original}\n\n🚫 CANCELLED, ${ctx.from.first_name || 'staff'}`).catch(() => {});
  } else {
    await ctx.reply(result.message, { parse_mode: 'Markdown' });
  }
}));

// ─── ADMIN "ACT AS CLINIC" PICKER ────────────────────────────────
bot.action(/^staffctx:([a-z0-9-]+)$/, safeHandler('staffctx_btn', async (ctx) => {
  if (!adminOnly(ctx)) return;
  const { supabase } = require('../supabase/client');
  const { data: clinic } = await supabase
    .from('clients')
    .select('id, name, slug')
    .eq('slug', ctx.match[1])
    .single();
  if (!clinic) {
    await ctx.answerCbQuery('Clinic not found');
    return;
  }
  adminStaffCtx.set(String(ctx.chat.id), clinic);
  await ctx.answerCbQuery(`Acting as ${clinic.name}`);
  await ctx.editMessageText(`👑 Admin mode, acting as *${clinic.name}*.\nTap the menu button again. Use /clinicfor to switch.`, { parse_mode: 'Markdown' }).catch(() => {});
}));

// ─── ONE-TAP STAFF LINKING ───────────────────────────────────────
// Sent on the approval message; also usable by staff directly.
bot.action(/^linkme:([0-9a-f-]{36})$/, safeHandler('linkme_btn', async (ctx) => {
  const { linkChatToClinic } = require('./multi-clinic-sender');
  const result = await linkChatToClinic(ctx.chat.id, ctx.match[1]);
  await ctx.answerCbQuery(result.success ? '✅ Linked!' : 'Link failed');
  if (result.success) {
    await ctx.reply(
      `🔗 You're now linked to *${result.clinicName}*.\nYou'll receive this clinic's alerts here. Tap /start for the staff menu.`,
      { parse_mode: 'Markdown' }
    );
  } else {
    await ctx.reply(`❌ Could not link: ${result.error || 'unknown error'}`);
  }
}));

bot.action('pendingonboarding', safeHandler('pendingonboarding_btn', async (ctx) => {
  if (!adminOnly(ctx)) return;
  await ctx.answerCbQuery('Loading...');
  const { handlePendingOnboarding } = require('./commands/onboarding-approvals');
  await handlePendingOnboarding(ctx);
}));

// ─── COMMAND HANDLER WRAPPER ─────────────────────────────────────
// ALL async command handlers wrapped with try/catch to prevent
// unhandled promise rejections from crashing the server.

function safeHandler(commandName, handlerFn) {
  return async (ctx) => {
    try {
      auditCommand(ctx.from.id, commandName, true);
      await handlerFn(ctx);
    } catch (err) {
      console.error(`[TELEGRAM] ${commandName} error:`, err.message);
      auditCommand(ctx.from.id, commandName, false, err.message);
      ctx.reply('\u26a0\ufe0f Command failed. Try again in a moment.').catch(() => {});
    }
  };
}

// Admin-only command guard — clinic staff may NOT use these
const adminCmd = (name, fn) => safeHandler(name, async (ctx) => {
  if (!adminOnly(ctx)) return;
  return fn(ctx);
});

bot.help(safeHandler('/help', async (ctx) => {
  if (isAdmin(ctx)) return commands.handleHelp(ctx);
  // Clinic staff help — their own command set
  await ctx.reply(
    '📖 *Clinic Staff Commands*\n\n' +
    '*Daily ops:*\n' +
    '`/patientpause <phone>`, Pause bot for a patient\n' +
    '`/patientresume <phone>`, Resume bot\n' +
    '`/patientstatus`, List paused conversations\n' +
    '`/callbacks`, Pending doctor callbacks\n' +
    '`/callbackdone <id>`, Mark callback complete\n\n' +
    '*Request changes (Moon Hands approves before going live):*\n' +
    '`/req_addservice "Name" $price durationMin`\n' +
    '`/req_updateprice "Name" $newPrice`\n' +
    '`/req_hours Monday 09:00 18:00`\n' +
    '`/req_faq Question? | Answer`\n' +
    '`/req_voice greeting "Your new greeting"`',
    { parse_mode: 'Markdown' }
  );
}));
bot.command('clients', adminCmd('/clients', commands.handleClients));
bot.command('testalerts', adminCmd('/testalerts', commands.handleTestAlerts));
bot.command('billing', adminCmd('/billing', commands.handleBilling));
bot.command('markpaid', adminCmd('/markpaid', commands.handleMarkPaid));
bot.command('setbilling', adminCmd('/setbilling', commands.handleSetBilling));
bot.command('suspend', adminCmd('/suspend', commands.handleSuspend));
bot.command('unsuspend', adminCmd('/unsuspend', commands.handleUnsuspend));
bot.command('viewconfig', adminCmd('/viewconfig', commands.handleViewConfig));
bot.command('addservice', adminCmd('/addservice', commands.handleAddService));
bot.command('updateprice', adminCmd('/updateprice', commands.handleUpdatePrice));
bot.command('removeservice', adminCmd('/removeservice', commands.handleRemoveService));
bot.command('updatehours', adminCmd('/updatehours', commands.handleUpdateHours));
bot.command('setbooking', adminCmd('/setbooking', commands.handleSetBooking));
bot.command('addfaq', adminCmd('/addfaq', commands.handleAddFaq));
bot.command('removefaq', adminCmd('/removefaq', commands.handleRemoveFaq));
bot.command('updatevoice', adminCmd('/updatevoice', commands.handleUpdateVoice));
bot.command('pause', adminCmd('/pause', commands.handlePause));
bot.command('resume', adminCmd('/resume', commands.handleResume));
bot.command('usage', adminCmd('/usage', commands.handleUsage));
bot.command('costs', adminCmd('/costs', commands.handleCosts));
bot.command('health', adminCmd('/health', commands.handleHealth));
bot.command('security', adminCmd('/security', commands.handleSecurity));
bot.command('threats', adminCmd('/threats', commands.handleThreats));
bot.command('authlog', adminCmd('/authlog', commands.handleAuthLog));
bot.command('debug', adminCmd('/debug', commands.handleDebug));
bot.command('testnotify', adminCmd('/testnotify', commands.handleTestNotify));
bot.command('notiflog', adminCmd('/notiflog', commands.handleNotifLog));

// v2.4.0: /calcheck — on-demand proof that the service account can READ
// each clinic's calendar + the SG holiday calendar. Calendar-sharing
// mistakes were fully silent before (zero events synced, gate fail-open,
// nobody knew — prod bug Nov 7). Plain text: Google error strings break
// Markdown parse_mode.
bot.command('calcheck', adminCmd('/calcheck', async (ctx) => {
  await ctx.reply('🔍 Checking calendar connections…');
  const { supabase } = require('../supabase/client');
  const { calendarSelfCheck } = require('../server/calendar-service');
  const { data: clinics, error } = await supabase
    .from('clients')
    .select('id, name, google_calendar_id')
    .eq('status', 'active');
  if (error) {
    return ctx.reply(`❌ Could not load clinics: ${error.message}`);
  }
  const report = await calendarSelfCheck(clinics || []);
  const lines = ['🗓 CALENDAR SELF-CHECK', ''];
  for (const c of report.clinics) {
    lines.push(`${c.ok ? '✅' : '❌'} ${c.name}, ${c.detail}`);
  }
  lines.push('');
  lines.push(`${report.holiday.ok ? '✅' : '❌'} SG public holidays, ${report.holiday.detail}`);
  lines.push('');
  lines.push('If a clinic fails: share that Google Calendar with moon-hands-calendar@moon-hands.iam.gserviceaccount.com ("Make changes to events"), then rerun /calcheck.');
  await ctx.reply(lines.join('\n'));
}));

// ─── ONBOARDING APPROVAL COMMANDS ────────────────────────────────
// Clinic submits form → onboarding_submissions (status='pending')
// Admin reviews → /pendingonboarding, /approveclinic, /rejectclinic

const onboardingApprovals = require('./commands/onboarding-approvals');

bot.command('pendingonboarding', adminCmd('/pendingonboarding', onboardingApprovals.handlePendingOnboarding));
bot.command('approveclinic', adminCmd('/approveclinic', onboardingApprovals.handleApproveClinic));
bot.command('rejectclinic', adminCmd('/rejectclinic', onboardingApprovals.handleRejectClinic));

// ─── ADMIN: /requests — list pending change requests ─────────────
bot.command('requests', adminCmd('/requests', async (ctx) => {
  const { listPendingRequests, ACTION_LABELS } = require('./change-requests');
  const pending = await listPendingRequests();
  if (pending.length === 0) {
    return ctx.reply('✅ No pending change requests.');
  }
  const lines = [`🔔 *PENDING CHANGE REQUESTS (${pending.length})*`, ''];
  pending.forEach((r, i) => {
    lines.push(`${i + 1}. *${r.clients?.name || 'Unknown'}*, ${ACTION_LABELS[r.action] || r.action}`);
    lines.push(`   ID: \`${r.id.slice(0, 8)}\` · ${new Date(r.created_at).toLocaleString('en-SG')}`);
  });
  lines.push('', 'Approve/reject from the original request message buttons.');
  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
}));

// ─── CLINIC STAFF: CHANGE REQUEST COMMANDS ───────────────────────
// These NEVER apply directly — they create a pending_changes row and
// notify Moon Hands admin with Approve/Reject buttons. Slug is resolved
// automatically from the staff chat's linked clinic.

// Admin "act as clinic" context — picked via inline buttons, in-memory only.
const adminStaffCtx = new Map(); // chatId(String) -> {id, name, slug}

async function resolveStaffClinic(ctx) {
  const chatId = ctx.chat.id;
  const { supabase } = require('../supabase/client');
  const { data: linked } = await supabase
    .from('clients')
    .select('id, name, slug')
    .contains('telegram_chat_ids', [chatId]);
  if (linked && linked.length > 0) return linked[0]; // primary linked clinic

  // Moon Hands admin fallback: admin may act as any clinic's staff.
  // With multiple active clinics, ask once and remember the pick (in-memory).
  if (String(chatId) === String(ADMIN_CHAT_ID)) {
    const picked = adminStaffCtx.get(String(chatId));
    if (picked) return picked;
    const { data: clinics } = await supabase
      .from('clients')
      .select('id, name, slug')
      .eq('status', 'active')
      .order('name');
    if (!clinics || clinics.length === 0) {
      await ctx.reply('❌ No active clinics found.');
      return null;
    }
    if (clinics.length === 1) {
      adminStaffCtx.set(String(chatId), clinics[0]);
      return clinics[0];
    }
    const keyboard = clinics.map(c => [{ text: c.name, callback_data: `staffctx:${c.slug}` }]);
    await ctx.reply('👑 Admin mode, which clinic are you acting for?\n\n(This is remembered until restart; use /clinicfor to switch.)', {
      reply_markup: { inline_keyboard: keyboard }
    });
    return null;
  }

  await ctx.reply('❌ Your Telegram is not linked to a clinic yet. Ask your Moon Hands admin for your clinic\'s linking link.');
  return null;
}

async function submitChangeRequest(ctx, action, payload) {
  const clinic = await resolveStaffClinic(ctx);
  if (!clinic) return;
  const { createChangeRequest, ACTION_LABELS } = require('./change-requests');
  const result = await createChangeRequest({
    clinicId: clinic.id,
    clinicName: clinic.name,
    action,
    payload,
    requestedBy: ctx.from.id,
  });
  if (result.success) {
    await ctx.reply(
      `📨 *Request Submitted*\n\n` +
      `🏥 ${clinic.name}\n` +
      `Action: ${ACTION_LABELS[action] || action}\n\n` +
      `Moon Hands will review and approve it. You'll be notified here once it's live (usually within 24h).`,
      { parse_mode: 'Markdown' }
    );
  } else {
    await ctx.reply(`❌ Could not submit request: ${result.error}`);
  }
}

bot.command('req_addservice', safeHandler('/req_addservice', async (ctx) => {
  const { normalizePrice } = require('../utils/price');
  const raw = ctx.message.text.replace('/req_addservice', '').trim();
  // Price may be fixed ($350) or a quoted range ("$50-$100")
  const match = raw.match(/[“"]([^”"]+)[”"]\s+[“"']?\$?(\d+(?:\s*[-–, ]\s*\$?\d+)?)[”"']?\s+(\d+)/);
  if (!match) {
    return ctx.reply('⚠️ Format: `/req_addservice "Service Name" $price durationMin`\nExamples:\n`/req_addservice "HIFU Treatment" $350 60`\n`/req_addservice "Consultation" "$50-$100" 60`', { parse_mode: 'Markdown' });
  }
  const [, name, rawPrice, duration] = match;
  const price = normalizePrice(rawPrice);
  if (!price) {
    return ctx.reply(`❌ Could not understand the price "${rawPrice}". Use a fixed amount ($350) or a quoted range ("$50-$100").`);
  }
  await submitChangeRequest(ctx, 'add_service', { name: name.trim(), price, duration: parseInt(duration) });
}));

bot.command('req_updateprice', safeHandler('/req_updateprice', async (ctx) => {
  const { normalizePrice } = require('../utils/price');
  const raw = ctx.message.text.replace('/req_updateprice', '').trim();
  const match = raw.match(/[“"]([^”"]+)[”"]\s+[“"']?\$?(\d+(?:\s*[-–, ]\s*\$?\d+)?)[”"']?/);
  if (!match) {
    return ctx.reply('⚠️ Format: `/req_updateprice "Service Name" $newPrice`\nExamples:\n`/req_updateprice "HIFU Treatment" $299`\n`/req_updateprice "Consultation" "$50-$100"`', { parse_mode: 'Markdown' });
  }
  const [, serviceName, rawPrice] = match;
  const newPrice = normalizePrice(rawPrice);
  if (!newPrice) {
    return ctx.reply(`❌ Could not understand the price "${rawPrice}". Use a fixed amount ($299) or a quoted range ("$50-$100").`);
  }
  await submitChangeRequest(ctx, 'update_price', { service_name: serviceName.trim(), new_price: newPrice });
}));

bot.command('req_hours', safeHandler('/req_hours', async (ctx) => {
  const args = ctx.message.text.split(/\s+/).slice(1);
  if (args.length < 3) {
    return ctx.reply('⚠️ Format: `/req_hours <day> HH:MM HH:MM`\nExample: `/req_hours Saturday 09:00 17:00`', { parse_mode: 'Markdown' });
  }
  const [day, openTime, closeTime] = args;
  await submitChangeRequest(ctx, 'update_hours', { day, open_time: openTime, close_time: closeTime });
}));

bot.command('req_faq', safeHandler('/req_faq', async (ctx) => {
  const raw = ctx.message.text.replace('/req_faq', '').trim();
  const parts = raw.split(/\s*\|\s*/, 2);
  if (parts.length !== 2) {
    return ctx.reply('⚠️ Format: `/req_faq Question? | Answer`\nExample: `/req_faq Parking available? | Free parking at rear`', { parse_mode: 'Markdown' });
  }
  const question = parts[0].replace(/^[“"]/, '').replace(/[”"]$/g, '').trim();
  await submitChangeRequest(ctx, 'add_faq', { question, answer: parts[1].trim() });
}));

bot.command('req_voice', safeHandler('/req_voice', async (ctx) => {
  const args = ctx.message.text.split(/\s+/).slice(1);
  if (args.length < 2) {
    return ctx.reply('⚠️ Format: `/req_voice <field> <value>`\nFields: name, greeting, tone, enthusiasm, notes\nExample: `/req_voice greeting "Welcome to Glow!"`', { parse_mode: 'Markdown' });
  }
  const field = args[0].toLowerCase();
  const value = args.slice(1).join(' ').replace(/^[“"]/, '').replace(/[”"]$/g, '');
  await submitChangeRequest(ctx, 'update_voice', { field, value });
}));

// v2.5.25 (A-1): clinic self-service for booking preferences — same
// approve-then-apply flow as every other change request.
bot.command('req_booking', safeHandler('/req_booking', async (ctx) => {
  const args = ctx.message.text.split(/\s+/).slice(1);
  if (args.length < 2) {
    return ctx.reply(
      '⚠️ Format: `/req_booking <setting> <value>`\n\n' +
      'Settings:\n' +
      '• `same_day`, on/off (allow same-day bookings)\n' +
      '• `min_notice`, hours of notice needed (0-48)\n' +
      '• `max_advance`, how far ahead patients can book, in days (1-90)\n\n' +
      'Example: `/req_booking same_day off`',
      { parse_mode: 'Markdown' }
    );
  }
  const ALIAS = {
    same_day: 'booking_allow_same_day',
    min_notice: 'booking_min_notice_hours',
    max_advance: 'booking_max_advance_days',
  };
  const field = ALIAS[args[0].toLowerCase()] || args[0].toLowerCase();
  const value = args.slice(1).join(' ');
  const { validateBookingSetting } = require('../supabase/client');
  const check = validateBookingSetting(field, value);
  if (!check.ok) return ctx.reply(`❌ ${check.error}`);
  await submitChangeRequest(ctx, 'update_booking_settings', { field, value: check.value });
}));

// ─── TEST CLOSING SUMMARY ────────────────────────────────────────

bot.command('testsummary', safeHandler('/testsummary', async (ctx) => {
  const chatId = ctx.chat.id;
  if (chatId.toString() !== ADMIN_CHAT_ID) {
    return ctx.reply('⚠️ Admin only.');
  }
  
  await ctx.reply('🧪 Triggering closing summary check...');
  
  try {
    const { checkAndSendClosingSummaries } = require('../jobs/closing-summary');
    await checkAndSendClosingSummaries();
    await ctx.reply('✅ Closing summary check completed. Check Render logs for details.');
  } catch (err) {
    console.error('[TELEGRAM /testsummary] Error:', err.message);
    await ctx.reply(`❌ Error: ${err.message}`);
  }
}));

// ─── STAFF TAKEOVER COMMANDS ─────────────────────────────────────
// Allow clinic staff to pause/resume bot per-patient to prevent
// bot↔staff double-reply conflicts when staff manually replies.

const {
  handlePauseCommand,
  handleResumeCommand,
  handleStatusCommand,
  handleTakeoverCommand
} = require('../middleware/staff-takeover');

bot.command('patientpause', safeHandler('/patientpause', async (ctx) => {
  const text = ctx.message.text;
  const chatId = ctx.chat.id;
  // For multi-clinic: resolve clinic from chat context
  // For now, pass null (staff-takeover handles null clinicId)
  await handlePauseCommand(bot.telegram, chatId, text, null);
}));

bot.command('patientresume', safeHandler('/patientresume', async (ctx) => {
  const text = ctx.message.text;
  const chatId = ctx.chat.id;
  await handleResumeCommand(bot.telegram, chatId, text);
}));

bot.command('patientstatus', safeHandler('/patientstatus', async (ctx) => {
  const chatId = ctx.chat.id;
  await handleStatusCommand(bot.telegram, chatId, null);
}));

bot.command('takeover', safeHandler('/takeover', async (ctx) => {
  const text = ctx.message.text;
  const chatId = ctx.chat.id;
  await handleTakeoverCommand(bot.telegram, chatId, text, null);
}));

// ─── DOCTOR CALLBACK COMMANDS (Handoff §19.2) ────────────────────
// Clinic staff: see/complete their own clinic's callbacks.
// Moon Hands admin: sees all clinics. Scoping enforced in callbacks.js.

const { handleCallbacks, handleCallbackDone } = require('./commands/callbacks');

bot.command('callbacks', safeHandler('/callbacks', async (ctx) => {
  await handleCallbacks(ctx);
}));

bot.command('callbackdone', safeHandler('/callbackdone', async (ctx) => {
  await handleCallbackDone(ctx);
}));

// Admin: switch which clinic staff commands act on
bot.command('clinicfor', safeHandler('/clinicfor', async (ctx) => {
  if (!adminOnly(ctx)) return;
  adminStaffCtx.delete(String(ctx.chat.id));
  await resolveStaffClinic(ctx); // shows the picker
}));

// ─── QUICK MENU KEYBOARD ─────────────────────────────────────────
// ReplyKeyboardMarkup with emoji buttons for common actions
// Matches the screenshot style: green grid buttons with icons

// ─── QUICK MENU KEYBOARD ─────────────────────────────────────────
// ReplyKeyboardMarkup with emoji buttons for clinic staff.
// DESIGN DECISION: Only show buttons clinic staff NEED for daily ops.
// DELIBERATELY EXCLUDED (business optics):
//   - 📈 Usage (could make clinics question subscription value)
//   - 🛡️ Security (internal Moon Hands concern, not clinic's)
//   - ➕ Add Service / 💰 Update Price / 🕐 Update Hours 
//     (clinic submits REQUEST, Moon Hands approves and applies)
//
// This prevents:
//   1. Clinics seeing low usage → unsubscribing
//   2. Clinics breaking bot with invalid data entry
//   3. No audit trail of who changed what

const QUICK_MENU_KEYBOARD = {
  keyboard: [
    [{ text: '📊 Status' }, { text: '⚙️ View Config' }, { text: '📝 Request Changes' }],
    [{ text: '⏸️ Pause AI' }, { text: '▶️ Resume AI' }, { text: '📋 My Bookings' }],
    [{ text: '❓ Help' }],
  ],
  resize_keyboard: true,
  one_time_keyboard: false,
};

// NOTE: /menu and /start handlers are defined above (combined admin + clinic staff).
// Clinic staff linking via /start GLOW001 and quick menu are handled there.
// The QUICK_MENU_KEYBOARD definition above is used by those combined handlers.

// ─── INLINE KEYBOARD CALLBACK HANDLER ────────────────────────────
// Handles taps on inline buttons (e.g., "▶️ Resume Bot", "🔄 Suggest Alternative")

bot.on('callback_query', async (ctx, next) => {
  // Wrap manually so we can call next() for unmatched callbacks
  // (safeHandler doesn't pass next through, which would swallow
  //  callbacks handled by bot.action() registrations below)
  try {
    auditCommand(ctx.from?.id, 'callback_query', true);
    await callbackQueryRouter(ctx, next);
  } catch (err) {
    console.error(`[TELEGRAM] callback_query error:`, err.message);
    auditCommand(ctx.from?.id, 'callback_query', false, err.message);
    ctx.reply('⚠️ Command failed. Try again in a moment.').catch(() => {});
  }
});

async function callbackQueryRouter(ctx, next) {
  // SECURITY: Validate callback query structure before processing
  if (!ctx.callbackQuery || !ctx.callbackQuery.data) {
    console.warn('[SECURITY] Invalid callback_query: missing data');
    return;
  }
  if (!ctx.callbackQuery.message || !ctx.callbackQuery.message.chat) {
    console.warn('[SECURITY] Invalid callback_query: missing message/chat');
    return ctx.answerCbQuery('Invalid request').catch(() => {});
  }
  
  const data = ctx.callbackQuery.data;
  const chatId = ctx.callbackQuery.message.chat.id;

  // ── Admin-only callback areas: main menu, clinic management, change approvals ──
  const ADMIN_CALLBACK_PREFIXES = ['menu_', 'act:', 'clinic_', 'chg_', 'clinicdash:', 'remed:'];
  if (ADMIN_CALLBACK_PREFIXES.some(p => data.startsWith(p))) {
    if (!isAdmin(ctx)) {
      await ctx.answerCbQuery('🔒 Moon Hands admin only').catch(() => {});
      return;
    }
  }

  // ── Delivery-failure remediation (v2.5.34): Retry / Ack on dropped WhatsApp messages ──
  if (data.startsWith('remed:')) {
    const parts = data.split(':');
    const { handleRemediationCallback } = require('../server/delivery-monitor');
    await handleRemediationCallback(ctx, parts[1], parts[2]);
    return;
  }

  // ── Change request approval: Approve & Apply ──
  if (data.startsWith('chg_ok:')) {
    const reqId = data.replace('chg_ok:', '');
    await ctx.answerCbQuery('Applying change...');
    const { applyChangeRequest } = require('./change-requests');
    const result = await applyChangeRequest(reqId, ctx.from.id);
    if (result.success) {
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      await ctx.reply(`✅ *APPROVED & APPLIED*\n\n🏥 ${result.clinicName}\n${result.summary}\n\n✓ Clinic notified · change is live`);
    } else {
      await ctx.reply(`⚠️ ${result.error || 'Failed to apply change'}`);
    }
    return;
  }

  // ── Change request approval: Reject ──
  if (data.startsWith('chg_no:')) {
    const reqId = data.replace('chg_no:', '');
    await ctx.answerCbQuery('Rejecting...');
    const { rejectChangeRequest } = require('./change-requests');
    const result = await rejectChangeRequest(reqId, ctx.from.id);
    if (result.success) {
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      await ctx.reply(`❌ *REQUEST REJECTED*\n\n🏥 ${result.clinicName}\n\n✓ Clinic notified · nothing was changed`);
    } else {
      await ctx.reply(`⚠️ ${result.error || 'Failed to reject'}`);
    }
    return;
  }

  // ── Resume bot for patient ──
  if (data.startsWith('resume:')) {
    const phone = data.replace('resume:', '');
    const result = require('../middleware/staff-takeover').resumeBot(phone);
    
    if (result.success) {
      await ctx.answerCbQuery(`Bot resumed for ${result.patientPhone}`);
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
      await ctx.reply(`🔊 Bot resumed for ${result.patientPhone}. The bot will now auto-reply to this patient again.`);
    } else {
      await ctx.answerCbQuery(result.error);
    }
    return;
  }
  
  // ── Clinic linking ──
  if (data.startsWith('link_clinic:') || data.startsWith('select_clinic:')) {
    const clinicId = data.split(':')[1];
    const isSelect = data.startsWith('select_clinic:');

    if (isSelect) {
      // Only valid if this chat is ALREADY linked to that clinic
      const { supabase } = require('../supabase/client');
      const { data: c } = await supabase
        .from('clients')
        .select('id, name, telegram_chat_ids')
        .eq('id', clinicId)
        .single();
      const already = (c?.telegram_chat_ids || []).some(id => String(id) === String(chatId));
      if (!already) {
        await ctx.answerCbQuery('Not authorized for this clinic');
        return;
      }
      await ctx.answerCbQuery(`Managing ${c.name}`);
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
      await ctx.reply(
        `✅ You're managing *${c.name}*.`,
        { parse_mode: 'Markdown', reply_markup: QUICK_MENU_KEYBOARD }
      );
      return;
    }

    // link_clinic: admin only — staff link via invite code or linking link
    if (!adminOnly(ctx)) return;
    const { linkChatToClinic } = require('./multi-clinic-sender');
    const result = await linkChatToClinic(chatId, clinicId);
    
    if (result.success) {
      await ctx.answerCbQuery(`Linked to ${result.clinicName}`);
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
      await ctx.reply(
        `✅ You're now linked to *${result.clinicName}*!`,
        { parse_mode: 'Markdown', reply_markup: QUICK_MENU_KEYBOARD }
      );
    } else {
      await ctx.answerCbQuery('Failed to link');
      await ctx.reply(`❌ ${result.error}`);
    }
    return;
  }
  
  // ── Suggest alternative timeslot ──
  // Step 1: Clinic taps "🔄 Suggest Alternative" on booking notification
  if (data.startsWith('suggest_alt_')) {
    const bookingId = data.replace('suggest_alt_', '');
    // Validate bookingId is a UUID-like string (prevent injection)
    if (!bookingId || bookingId.length < 8) {
      return ctx.answerCbQuery('Invalid booking ID');
    }
    // Store with size-limited, TTL-aware setter
    const { setPendingAlternative } = require('./booking-notifications');
    setPendingAlternative(chatId, bookingId);
    
    await ctx.answerCbQuery('Suggesting alternative time');
    await ctx.reply(
      `🔄 *Suggest Alternative Time*\n\n` +
      `Please reply with the alternative time you'd like to offer:\n\n` +
      `Examples:\n` +
      `• "Wednesday 3pm"\n` +
      `• "Tomorrow at 2:30pm"\n` +
      `• "Next Monday 10am"`,
      { parse_mode: 'Markdown' }
    );
    return;
  }
  
  // ── Patient confirms alternative timeslot ──
  if (data.startsWith('confirm_alt_')) {
    const bookingId = data.replace('confirm_alt_', '');
    // Forward to booking confirmation handler
    const { handlePatientConfirmAlternative } = require('./booking-notifications');
    const result = await handlePatientConfirmAlternative(bookingId);
    if (result.success) {
      await ctx.answerCbQuery('Alternative confirmed');
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
    } else {
      await ctx.answerCbQuery(`❌ ${result.error}`, { show_alert: true });
    }
    return;
  }
  
  // ── Clinic menu selection ──
  // These are handled here because this catch-all runs before bot.action()
  // handlers registered later. Without this, clinic_menu: callbacks get lost.
  if (data.startsWith('clinic_menu:')) {
    const slug = data.replace('clinic_menu:', '');
    await ctx.answerCbQuery(`Loading ${slug}...`);
    await commands.showClinicMenu(ctx, slug);
    return;
  }
  
  // ── Clinic action buttons ──
  if (data.startsWith('clinic_viewconfig:')) {
    const slug = data.replace('clinic_viewconfig:', '');
    await ctx.answerCbQuery('Loading config...');
    await commands.handleViewConfig(ctx, slug);
    return;
  }
  if (data.startsWith('clinic_usage:')) {
    const slug = data.replace('clinic_usage:', '');
    await ctx.answerCbQuery('Loading usage...');
    await commands.handleUsage(ctx, slug);
    return;
  }
  if (data.startsWith('clinic_pause:')) {
    const slug = data.replace('clinic_pause:', '');
    await ctx.answerCbQuery(`Pausing ${slug}...`);
    await commands.handlePause(ctx, slug);
    return;
  }
  if (data.startsWith('clinic_resume:')) {
    const slug = data.replace('clinic_resume:', '');
    await ctx.answerCbQuery(`Resuming ${slug}...`);
    await commands.handleResume(ctx, slug);
    return;
  }
  
  // Unmatched callback — pass to bot.action() handlers registered below
  // (clinic_addservice:, clinic_updateprice:, clinic_hours:, clinic_faq:,
  //  clinic_voice:, appt_yes:, appt_no:, etc.)
  return next();
}

// ─── BUTTON TEXT HANDLERS ────────────────────────────────────────
// These handle taps on the ReplyKeyboard buttons (not /commands)

bot.hears('📊 Status', safeHandler('📊 Status', async (ctx) => {
  await handleStatusCommand(bot.telegram, ctx.chat.id, null);
}));

bot.hears('⚙️ View Config', safeHandler('⚙️ View Config', async (ctx) => {
  // Clinic staff see THEIR OWN clinic's config (read-only view)
  const clinic = await resolveStaffClinic(ctx);
  if (!clinic) return;
  await commands.handleViewConfig(ctx, clinic.slug);
}));

bot.hears('📝 Request Changes', safeHandler('📝 Request Changes', async (ctx) => {
  // Resolve the clinic first — examples and wording follow the clinic's industry
  const clinic = await resolveStaffClinic(ctx);
  if (!clinic) return;

  const { supabase } = require('../supabase/client');
  const { data: cfgRow } = await supabase
    .from('client_configs')
    .select('config')
    .eq('client_id', clinic.id)
    .single();
  const isChiro = cfgRow?.config?.industry === 'chiropractic';

  // Industry-aware examples (chiro vs aesthetic)
  const ex = isChiro ? {
    add: '`/req_addservice "Chiropractic Adjustment" $90 30`',
    range: '`/req_addservice "Initial Consultation" "$100-$150" 60`',
    price: '`/req_updateprice "Chiropractic Adjustment" $85`',
    priceRange: '`/req_updateprice "Initial Consultation" "$100-$150"`',
    voice: '`/req_voice greeting "Welcome to our clinic!"`',
    item: 'service',
  } : {
    add: '`/req_addservice "HIFU Treatment" $350 60`',
    range: '`/req_addservice "Consultation" "$50-$100" 60`',
    price: '`/req_updateprice "HIFU Treatment" $299`',
    priceRange: '`/req_updateprice "Consultation" "$50-$100"`',
    voice: '`/req_voice greeting "Welcome to our clinic!"`',
    item: 'treatment',
  };

  await ctx.reply(
    `📝 *Request Changes, ${clinic.name}*\n\n` +
    'Changes are reviewed and approved by Moon Hands before going live. ' +
    'Send your request with one of these commands:\n\n' +
    `*Add a ${ex.item}:*\n` +
    `${ex.add}\n` +
    `(price can be a range: ${ex.range})\n\n` +
    '*Update a price:*\n' +
    `${ex.price}\n` +
    `(or a range: ${ex.priceRange})\n\n` +
    '*Update operating hours:*\n' +
    '`/req_hours Saturday 09:00 17:00`\n\n' +
    '*Add an FAQ:*\n' +
    '`/req_faq Parking available? | Free parking at rear`\n\n' +
    '*Update bot voice/greeting:*\n' +
    `${ex.voice}\n\n` +
    'You\'ll get a Telegram notification here once approved (usually within 24h).',
    { parse_mode: 'Markdown' }
  );
}));

bot.hears('⏸️ Pause AI', safeHandler('⏸️ Pause AI', async (ctx) => {
  await ctx.reply(
    '⏸️ *Pause Bot for a Patient*\n\n' +
    'Send the patient\'s phone number:\n' +
    '`/patientpause +6581234567`',
    { parse_mode: 'Markdown' }
  );
}));

bot.hears('▶️ Resume AI', safeHandler('▶️ Resume AI', async (ctx) => {
  await ctx.reply(
    '▶️ *Resume Bot for a Patient*\n\n' +
    'Send the patient\'s phone number:\n' +
    '`/patientresume +6581234567`',
    { parse_mode: 'Markdown' }
  );
}));

bot.hears('📋 My Bookings', safeHandler('📋 My Bookings', async (ctx) => {
  // Show UPCOMING APPOINTMENTS — scoped to the clinic(s) this chat is linked to.
  // (Previously this showed the admin's client list, which is meaningless
  //  for clinic staff.) Admin (no linked clinics) sees all clinics' bookings.
  const chatId = ctx.chat.id;
  const { supabase } = require('../supabase/client');
  // Markdown v1 escaper — only _ * ` [ are special there. (The v2 escaper
  // also escapes '-' and '+', which then show up as literal backslashes.)
  const esc1 = (t) => String(t ?? '').replace(/([_*`\[])/g, '\\$1');

  const { data: linked } = await supabase
    .from('clients')
    .select('id, name')
    .contains('telegram_chat_ids', [chatId]);
  const clinicIds = (linked || []).map(c => c.id);

  // v2.5.25 (A-3): SG calendar day — UTC "today" listed yesterday's
  // appointments between midnight and 8am SGT
  const today = require('../utils/date-helpers').getTodaySG();
  let query = supabase
    .from('appointments')
    .select('*, clients(name)')
    .gte('appointment_date', today)
    .in('status', ['confirmed', 'pending', 'booked', 'pending_alternative'])
    .order('appointment_date', { ascending: true })
    .order('appointment_time', { ascending: true })
    .limit(15);
  if (clinicIds.length > 0) {
    query = query.in('client_id', clinicIds);
  }

  const { data: bookings, error } = await query;
  if (error) {
    console.error('[TELEGRAM] My Bookings query error:', error.message);
    return ctx.reply('⚠️ Could not load bookings. Try again in a moment.');
  }
  if (!bookings || bookings.length === 0) {
    return ctx.reply('📋 No upcoming bookings.');
  }

  const statusEmoji = { confirmed: '✅', booked: '✅', pending: '⏳', pending_alternative: '🔄' };
  const lines = [`📋 *UPCOMING BOOKINGS (${bookings.length})*`, ''];
  for (const b of bookings) {
    const clinicTag = clinicIds.length === 0 ? ` · ${esc1(b.clients?.name || '?')}` : '';
    // v2.5.35 (Ash): Add-to-Calendar tap state — the closest honest signal of
    // "patient saved it". ✗ means the link was sent but never tapped; the
    // calendar nudge job (business hours, window-checked) follows up once.
    const calTag = b.cal_cta_sent_at ? (b.cal_cta_tapped_at ? ' · 📆✓' : ' · 📆✗') : '';
    lines.push(
      `${statusEmoji[b.status] || '❓'} *${b.appointment_date}* ${String(b.appointment_time).slice(0, 5)}, ${esc1(b.customer_name || '?')}, ${esc1(b.service || 'General')}${calTag}${clinicTag}`
    );
  }
  lines.push('');
  lines.push('_⏳ = pending approval · 🔄 = alternative time suggested_');
  lines.push('_📆✓ = calendar saved · 📆✗ = link sent, not tapped yet_');

  // v2.2.3: pending bookings get inline Approve/Reject right in this list,
  // so staff act here instead of hunting the notification message. The
  // approve_/reject_ handlers already exist and are authorization-checked.
  const pendingRows = bookings
    .filter(b => b.status === 'pending')
    .slice(0, 8)
    .map(b => ([
      { text: `✅ Approve ${String(b.appointment_date).slice(5)} ${String(b.appointment_time).slice(0, 5)} ${String(b.customer_name || '').slice(0, 12)}`, callback_data: `approve_${b.id}` },
      { text: '❌ Reject', callback_data: `reject_${b.id}` },
      // v2.2.9: suggest-alternative reachable even when the original
      // notification was missed — the suggest_alt_ callback handler and
      // handleClinicSuggestAlternative work off the pendingAlternatives
      // map, not the notification message.
      { text: '🔄 Alt time', callback_data: `suggest_alt_${b.id}` }
    ]));
  const confirmedRows = bookings
    .filter(b => b.status === 'confirmed')
    .slice(0, 4)
    .map(b => ([
      { text: `🗑 Cancel ${String(b.appointment_date).slice(5)} ${String(b.appointment_time).slice(0, 5)} ${String(b.customer_name || '').slice(0, 12)}`, callback_data: `cancelreq_${b.id}` }
    ]));
  const opts = { parse_mode: 'Markdown' };
  if (pendingRows.length > 0) lines.push('', '⏳ *Pending, approve, reject, or offer another time:*');
  if (confirmedRows.length > 0) lines.push('', '🗑 *Confirmed, tap to cancel:*');
  const allRows = [...pendingRows, ...confirmedRows];
  if (allRows.length > 0) {
    opts.reply_markup = { inline_keyboard: allRows };
  }
  await ctx.reply(lines.join('\n'), opts);
}));

bot.hears('❓ Help', safeHandler('❓ Help', async (ctx) => {
  await ctx.reply(
    '📖 *Moon Hands Help*\n\n' +
    '💡 Quick tip: tap /menu anytime for quick button shortcuts.\n\n' +
    '*Staff Controls:*\n' +
    '`/patientpause <phone>`, Pause bot for patient\n' +
    '`/patientresume <phone>`, Resume bot for patient\n' +
    '`/patientstatus`, List paused conversations\n' +
    '`/takeover <phone>`, Take over conversation\n\n' +
    '*What these do:*\n' +
    'When you need to reply to a patient manually (e.g., complaint, complex question), pause the bot first so the patient doesn\'t get two conflicting replies.\n\n' +
    '*Requesting Changes:*\n' +
    'Tap 📝 Request Changes to submit changes to your treatments, pricing, or hours. Moon Hands reviews and applies them to ensure everything works correctly.\n\n' +
    'Need help? Contact Pixel Vault support.',
    { parse_mode: 'Markdown' }
  );
}));

// ─── APPOINTMENT ATTENDANCE CALLBACKS ────────────────────────────
// YES/NO buttons from daily booking summary + post-appointment checks.
// v2.3.8: FIRST TAP WINS. The same appointment can be prompted twice (morning
// summary keyboard + timed check) and Ash's screenshots proved both taps used
// to succeed (last-write-wins → wrong data). Now the second tap is refused,
// every live copy of the prompt is settled cross-message, and a settled
// message offers a same-day correction path (appt_flip → confirm → flip).

// Shared post-tap sync: settle every OTHER live prompt for this appointment,
// and settle the tapped message itself if refs didn't cover it.
async function settleAfterTap(ctx, appt) {
  const { syncAttendanceMessages, settledKeyboard } = require('../jobs/daily-booking-summary');
  const edited = await syncAttendanceMessages(appt);
  const msgKey = `${ctx.chat.id}:${ctx.callbackQuery?.message?.message_id}`;
  if (!edited.has(msgKey)) {
    try {
      await ctx.editMessageReplyMarkup({ inline_keyboard: settledKeyboard(appt.id) });
    } catch (e) { /* message may be gone or already settled */ }
  }
}

bot.action(/^appt_yes:([0-9a-f-]{36})$/i, safeHandler('appt_yes', async (ctx) => {
  // v2.3.6: callback_data is now just the appointment UUID (45 bytes) — the old
  // two-segment format exceeded Telegram's 64-byte limit and never fired in prod.
  const apptId = ctx.match[1];
  const { markAppointmentAttendance } = require('../jobs/daily-booking-summary');

  const result = await markAppointmentAttendance(apptId, true, ctx.from.id);

  if (result.success) {
    await ctx.answerCbQuery('Marked as showed up');
    await settleAfterTap(ctx, { id: apptId, ...result.appointment });
    await ctx.reply(`✅ ${result.appointment?.customer_name || 'Patient'} marked as *showed up*.\n\n_Updated in weekly optimization data._`, { parse_mode: 'Markdown' });
  } else if (result.alreadyMarked) {
    await ctx.answerCbQuery(`Already marked as ${result.status === 'completed' ? 'showed up' : result.status}, tap ↩️ Change attendance to correct`, { show_alert: true });
    await settleAfterTap(ctx, { id: apptId, ...result.appointment });
  } else if (result.error === 'cancelled') {
    await ctx.answerCbQuery('This appointment was cancelled, no attendance needed', { show_alert: true });
  } else {
    await ctx.answerCbQuery('Error marking attendance');
  }
}));

bot.action(/^appt_no:([0-9a-f-]{36})$/i, safeHandler('appt_no', async (ctx) => {
  // v2.3.6: callback_data is now just the appointment UUID (45 bytes).
  const apptId = ctx.match[1];
  const { markAppointmentAttendance } = require('../jobs/daily-booking-summary');

  const result = await markAppointmentAttendance(apptId, false, ctx.from.id);

  if (result.success) {
    await ctx.answerCbQuery('Marked as no-show');
    await settleAfterTap(ctx, { id: apptId, ...result.appointment });
    await ctx.reply(`❌ ${result.appointment?.customer_name || 'Patient'} marked as *no-show*.\n\n_This will be analyzed in the weekly optimization loop._`, { parse_mode: 'Markdown' });
  } else if (result.alreadyMarked) {
    await ctx.answerCbQuery(`Already marked as ${result.status === 'completed' ? 'showed up' : result.status}, tap ↩️ Change attendance to correct`, { show_alert: true });
    await settleAfterTap(ctx, { id: apptId, ...result.appointment });
  } else if (result.error === 'cancelled') {
    await ctx.answerCbQuery('This appointment was cancelled, no attendance needed', { show_alert: true });
  } else {
    await ctx.answerCbQuery('Error marking attendance');
  }
}));

// ─── ATTENDANCE CORRECTION (v2.3.8, path b) ──────────────────────
// Settled messages carry one "↩️ Change attendance" button. Tapping it the
// SAME SG day swaps the keyboard for a confirm pair; confirming flips
// completed ↔ no_show. Past days are locked (weekly math has consumed them).

bot.action(/^appt_flip:([0-9a-f-]{36})$/i, safeHandler('appt_flip', async (ctx) => {
  const apptId = ctx.match[1];
  const { getAttendanceState } = require('../jobs/daily-booking-summary');
  const { getTodaySG } = require('../utils/date-helpers');

  const state = await getAttendanceState(apptId);
  if (!state || !state.attendance_marked_at) {
    await ctx.answerCbQuery('Nothing to correct, attendance not marked yet', { show_alert: true });
    return;
  }
  if (state.appointment_date !== getTodaySG()) {
    await ctx.answerCbQuery('Past-day attendance is locked, contact Pixel Vault support to correct', { show_alert: true });
    return;
  }
  const opposite = state.status === 'completed' ? 'no-show' : 'showed up';
  // appt_flipgo:{uuid} = 48 bytes, appt_flipcx:{uuid} = 48 bytes (limit 64)
  await ctx.answerCbQuery();
  await ctx.editMessageReplyMarkup({ inline_keyboard: [
    [{ text: `✅ Yes, change to ${opposite}`, callback_data: `appt_flipgo:${apptId}` }],
    [{ text: '❌ Cancel', callback_data: `appt_flipcx:${apptId}` }],
  ] });
}));

bot.action(/^appt_flipgo:([0-9a-f-]{36})$/i, safeHandler('appt_flipgo', async (ctx) => {
  const apptId = ctx.match[1];
  const { flipAttendance } = require('../jobs/daily-booking-summary');

  const result = await flipAttendance(apptId, ctx.from.id);

  if (result.success) {
    await ctx.answerCbQuery('Attendance corrected');
    await settleAfterTap(ctx, { id: apptId, ...result.appointment });
    const label = result.flippedTo === 'completed' ? 'showed up' : 'no-show';
    await ctx.reply(`🔁 ${result.appointment?.customer_name || 'Patient'} attendance corrected to *${label}*.\n\n_Weekly optimization data updated._`, { parse_mode: 'Markdown' });
  } else if (result.error === 'past_day') {
    await ctx.answerCbQuery('Past-day attendance is locked', { show_alert: true });
  } else if (result.error === 'not_marked') {
    await ctx.answerCbQuery('Nothing to correct, attendance not marked yet', { show_alert: true });
  } else {
    await ctx.answerCbQuery('Error correcting attendance');
  }
}));

bot.action(/^appt_flipcx:([0-9a-f-]{36})$/i, safeHandler('appt_flipcx', async (ctx) => {
  const apptId = ctx.match[1];
  const { settledKeyboard } = require('../jobs/daily-booking-summary');
  await ctx.answerCbQuery('Kept as-is');
  try {
    await ctx.editMessageReplyMarkup({ inline_keyboard: settledKeyboard(apptId) });
  } catch (e) { /* best-effort */ }
}));

// ─── CLINIC SELECTION CALLBACKS ──────────────────────────────────
// When user taps a clinic name from /clients, show the clinic action menu

bot.action(/^clinic_menu:(.+)$/, safeHandler('clinic_menu', async (ctx) => {
  const slug = ctx.match[1];
  await ctx.answerCbQuery(`Loading ${slug}...`);
  await commands.showClinicMenu(ctx, slug);
}));

// Clinic action callbacks — execute directly (one-tap)
bot.action(/^clinic_viewconfig:(.+)$/, safeHandler('clinic_viewconfig', async (ctx) => {
  const slug = ctx.match[1];
  await ctx.answerCbQuery(`Loading config...`);
  await commands.handleViewConfig(ctx, slug);
}));

bot.action(/^clinic_usage:(.+)$/, safeHandler('clinic_usage', async (ctx) => {
  const slug = ctx.match[1];
  await ctx.answerCbQuery(`Loading usage...`);
  await commands.handleUsage(ctx, slug);
}));

bot.action(/^clinic_pause:(.+)$/, safeHandler('clinic_pause', async (ctx) => {
  const slug = ctx.match[1];
  await ctx.answerCbQuery(`Pausing ${slug}...`);
  await commands.handlePause(ctx, slug);
}));

bot.action(/^clinic_resume:(.+)$/, safeHandler('clinic_resume', async (ctx) => {
  const slug = ctx.match[1];
  await ctx.answerCbQuery(`Resuming ${slug}...`);
  await commands.handleResume(ctx, slug);
}));

// Clinic action callbacks — show typed command with pre-filled slug
bot.action(/^clinic_addservice:(.+)$/, safeHandler('clinic_addservice', async (ctx) => {
  const slug = ctx.match[1];
  await ctx.answerCbQuery();
  await ctx.reply(
    `➕ Add Service to *${slug}*\n\nType:\n/addservice ${slug} "Service Name" $price durationMin\n\nExample:\n/addservice ${slug} "HIFU Treatment" $350 60`,
    BACK_TO_MENU
  );
}));

bot.action(/^clinic_updateprice:(.+)$/, safeHandler('clinic_updateprice', async (ctx) => {
  const slug = ctx.match[1];
  await ctx.answerCbQuery();
  await ctx.reply(
    `💰 Update Price for *${slug}*\n\nType:\n/updateprice ${slug} "Service Name" $newPrice\n\nExample:\n/updateprice ${slug} "HIFU Treatment" $299`,
    BACK_TO_MENU
  );
}));

bot.action(/^clinic_hours:(.+)$/, safeHandler('clinic_hours', async (ctx) => {
  const slug = ctx.match[1];
  await ctx.answerCbQuery();
  await ctx.reply(
    `🕐 Update Hours for *${slug}*\n\nType:\n/updatehours ${slug} <day> HH:MM HH:MM\n\nExample:\n/updatehours ${slug} Saturday 09:00 17:00`,
    BACK_TO_MENU
  );
}));

bot.action(/^clinic_faq:(.+)$/, safeHandler('clinic_faq', async (ctx) => {
  const slug = ctx.match[1];
  await ctx.answerCbQuery();
  await ctx.reply(
    `❓ Add FAQ for *${slug}*\n\nType:\n/addfaq ${slug} "Question?" | "Answer"\n\nExample:\n/addfaq ${slug} "Parking available?" | "Free parking at rear"`,
    BACK_TO_MENU
  );
}));

bot.action(/^clinic_voice:(.+)$/, safeHandler('clinic_voice', async (ctx) => {
  const slug = ctx.match[1];
  await ctx.answerCbQuery();
  await ctx.reply(
    `🎤 Update Brand Voice for *${slug}*\n\nType:\n/updatevoice ${slug} <field> <value>\n\nFields: name, greeting, tone, enthusiasm, notes\n\nExample:\n/updatevoice ${slug} greeting "Welcome to Glow!"`,
    BACK_TO_MENU
  );
}));

// ─── BOOKING APPROVAL COMMANDS ───────────────────────────────────

const approvals = require('./commands/approvals');

bot.command('pending', safeHandler('/pending', (ctx) => approvals.handlePending(bot, ctx.message)));
bot.command('approve', safeHandler('/approve', (ctx) => {
  const args = ctx.message.text.split(' ').slice(1);
  return approvals.handleApprove(bot, ctx.message, args);
}));
bot.command('reject', safeHandler('/reject', (ctx) => {
  const args = ctx.message.text.split(' ').slice(1);
  return approvals.handleReject(bot, ctx.message, args);
}));

// ─── TEXT MESSAGE HANDLER ────────────────────────────────────────

bot.on('text', async (ctx) => {
  try {
    const text = ctx.message.text.trim();
    const chatId = ctx.chat.id;
    
    // Check if clinic is replying with an alternative time suggestion
    const { pendingAlternatives, handleClinicSuggestAlternative } = require('./booking-notifications');
    const chatKey = String(chatId);
    const pending = pendingAlternatives.get(chatKey);
    console.log(`[TELEGRAM] Text handler: chatId=${chatId}, chatKey=${chatKey}, pending=${JSON.stringify(pending)}, mapSize=${pendingAlternatives.size}, keys=[${Array.from(pendingAlternatives.keys()).join(',')}]`);
    if (pending && pending.bookingId) {
      console.log(`[TELEGRAM] Processing alternative time suggestion from chat ${chatId}: "${text}"`);
      const result = await handleClinicSuggestAlternative(chatId, text);
      if (result.success) {
        return await ctx.reply(`🔄 Alternative time suggested: *${text}*\n✓ Patient notified on WhatsApp`);
      } else {
        return await ctx.reply(`❌ ${result.error}`);
      }
    }
    
    // Quick shortcuts for common actions
    if (text.toLowerCase() === 'status') {
      auditCommand(ctx.from.id, 'status-shortcut', true);
      return await commands.handleHealth(ctx);
    }
    if (text.toLowerCase() === 'clients') {
      auditCommand(ctx.from.id, 'clients-shortcut', true);
      return await commands.handleClients(ctx);
    }
    
    // Unknown command
    auditCommand(ctx.from.id, text, false, 'UNKNOWN_COMMAND');
    await ctx.reply(
      `Hmm, I don't recognize that command.\n\n` +
      `Use /help to see all available commands.`
    );
  } catch (err) {
    console.error('[TELEGRAM] Text handler error:', err.message);
  }
});

// ─── ERROR HANDLING ──────────────────────────────────────────────

bot.catch((err, ctx) => {
  console.error(`[ERROR] Bot error for ${ctx.updateType}:`, err.message);
  auditCommand(ctx.from?.id, 'error', false, err.message);
  ctx.reply('\u26a0\ufe0f Something went wrong. Check logs or try again.').catch(() => {});
});

// ─── START ───────────────────────────────────────────────────────

// v2.5.2 launch supervisor.
// Telegraf 4.16 internals (verified against lib/core/network/polling.js +
// lib/telegraf.js): bot.launch() AWAITS the polling loop — it rejects when
// polling DIES (401/409 throw out of telegraf's loop; FetchError/429/5xx are
// retried inside telegraf). So this one catch handles BOTH boot failures AND
// mid-life polling death. Side effect of the same design: any log placed
// AFTER "await bot.launch(...)" only prints at shutdown — v2.5.1's "Bot
// started" line never printed while healthy.
//
// The v2.5.1 flaw that deafened prod (Ash 2026-11-12 — all 3 onboarding card
// buttons dead for ~6h while /health stayed green): a LIFETIME budget of 8
// attempts, then "continues without Telegram bot" forever. Now:
//   • 409 / network errors  → retry FOREVER with capped backoff
//     (deploy overlaps always end; Render's old instance always dies)
//   • a launch that survives >= 5 min earns a FRESH budget
//     (mid-life death is a different failure class than a boot storm)
//   • 401 (bad token) / unknown errors → alert admin, then process.exit(1)
//     so Render restarts the whole service — never run green-but-deaf again.
// dropPendingUpdates stays FALSE (v2.5.1): deploys must not discard in-flight
// taps/commands. Replay safety: onboarding resolveSubmission only matches
// status='pending' (replayed taps degrade to "not found"), and confirm_alt_
// has the v2.4.6 acceptance-marker guard.
const BOT_VERSION = '2.5.44';
const RETRY_DELAY_MS = 3000;
const RETRY_DELAY_CAP_MS = 30000;
const STABLE_MS = 5 * 60 * 1000;

let currentLaunchToken = null;

// Plain sendMessage — works even while polling is broken (sends don't use
// getUpdates), so the admin can always be told the bot is in trouble.
async function alertAdmin(text) {
  try { await bot.telegram.sendMessage(ADMIN_CHAT_ID, text); }
  catch (e) { console.error('[TELEGRAM] Admin alert failed:', e.message); }
}

async function startBot(attempt = 1) {
  const launchedAt = Date.now();
  const launchToken = {};
  currentLaunchToken = launchToken;
  setPollingState(attempt === 1 && botTelemetry.relaunchCount === 0 ? 'booting' : 'restarting');
  console.log(`[${new Date().toISOString()}] Moon Hands Telegram Bot launching (attempt ${attempt})`);
  console.log(`  Admin: ${ADMIN_CHAT_ID}`);
  console.log(`  Mode: Polling (dropPendingUpdates: false)`);
  console.log(`  Security: Rate limiting + Input sanitization + Injection detection ACTIVE`);

  // launch() resolves only at shutdown, so polling health can't be awaited.
  // If this launch survives 60s without rejecting, call polling established
  // and tell the admin (deploy verification now includes bot state).
  setTimeout(() => {
    if (currentLaunchToken === launchToken && botTelemetry.pollingState !== 'dead') {
      const wasRelaunch = botTelemetry.relaunchCount > 0;
      setPollingState('polling');
      alertAdmin(wasRelaunch
        ? `✅ Moon Hands bot v${BOT_VERSION}: polling re-established after interruption.`
        : `🤖 Moon Hands bot v${BOT_VERSION} up, polling established.`).catch(() => {});
    }
  }, 60000).unref();

  try {
    await bot.launch({ dropPendingUpdates: false });
    if (currentLaunchToken === launchToken) setPollingState('dead');
    console.log(`[${new Date().toISOString()}] Telegram polling loop exited cleanly`);
  } catch (err) {
    if (currentLaunchToken !== launchToken) return; // superseded by shutdown
    currentLaunchToken = null;
    const code = err.response?.error_code;
    const is409 = code === 409 || (err.message || '').includes('409');
    const is401 = code === 401;
    // Network-level failures (no HTTP response object): DNS, socket reset, timeout.
    const isNetwork = !err.response;
    botTelemetry.lastPollingError = { message: err.message, code: code ?? null, at: new Date().toISOString() };
    botTelemetry.relaunchCount++;
    setPollingState('restarting');

    const survivedMs = Date.now() - launchedAt;
    const effectiveAttempt = survivedMs >= STABLE_MS ? 1 : attempt;

    if (is409 || isNetwork) {
      const waitMs = Math.min(RETRY_DELAY_MS * effectiveAttempt, RETRY_DELAY_CAP_MS);
      console.warn(`[TELEGRAM] ${is409 ? '409 Conflict (another poller alive, normal during deploys)' : 'Network error'}, survived ${Math.round(survivedMs / 1000)}s, attempt ${effectiveAttempt}, retrying in ${waitMs}ms`);
      if (effectiveAttempt === 1) {
        await alertAdmin(`⚠️ Moon Hands bot v${BOT_VERSION}: polling interrupted (${is409 ? '409 conflict' : 'network error'}). Auto-retrying, no action needed unless this repeats.`);
      }
      await new Promise(r => setTimeout(r, waitMs));
      return startBot(effectiveAttempt + 1);
    }

    // 401 = Telegram rejected the token; anything else = unknown failure
    // class. Neither is fixable by retrying in-process. Fail LOUD: alert,
    // then exit so Render restarts the whole service.
    console.error(`[TELEGRAM] Non-retryable polling failure: ${is401 ? '401 Unauthorized, check TELEGRAM_BOT_TOKEN' : err.message}`);
    setPollingState('dead');
    await alertAdmin(`🚨 Moon Hands bot v${BOT_VERSION} DIED: ${is401 ? 'Telegram rejected the bot token (401)' : err.message}. Service exiting so Render restarts it.`);
    process.exit(1);
  }
}

startBot();

// Graceful shutdown — v2.5.2: actually EXIT after stopping. A lingering old
// instance extends the deploy-overlap 409 window for its replacement.
function gracefulShutdown(signal) {
  currentLaunchToken = null;
  setPollingState('dead');
  try { rateLimiter.destroy(); } catch {}
  try { bot.stop(signal); } catch {}
  setTimeout(() => process.exit(0), 1500).unref();
}
process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
