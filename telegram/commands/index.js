/**
 * Moon Hands - Telegram Bot Command Handlers
 * All admin commands for managing client configurations
 */

const db = require('../../supabase/client');

// ─── FORMAT HELPERS ──────────────────────────────────────────────

function escapeMarkdown(text) {
  // Coerce to string: config data with null/undefined fields (closed-day
  // hours, {q,a}-shaped FAQs) used to crash View Config outright (v2.2.3).
  return String(text ?? '').replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}

function formatConfig(config, client) {
  if (!config || !client) return '\u274c Client not found.';

  const services = (config.services || [])
    .map(s => `  \u2022 ${escapeMarkdown(s.name)} \u2013 ${escapeMarkdown(s.price)} \(${s.duration}min\)`)
    .join('\n') || '  None';

  const hours = (config.operating_hours || [])
    .map(h => (h.isOpen === false || !h.open_time || !h.close_time)
      ? `  \u2022 ${escapeMarkdown(h.day)}: Closed`
      : `  \u2022 ${escapeMarkdown(h.day)}: ${escapeMarkdown(h.open_time)}\u2013${escapeMarkdown(h.close_time)}`)
    .join('\n') || '  Not set';

  const faqs = (config.faqs || [])
    // FAQ entries come in two shapes: {question} (aesthetic) and {q} (chiro), v2.2.3
    .map((f, i) => `  ${i + 1}. ${escapeMarkdown(f.question || f.q || '(untitled)')}`)
    .join('\n') || '  None';

  return [
    `\ud83d\udccb *Client: ${escapeMarkdown(client.name)}*`,
    `Status: ${client.status || 'active'}`,
    `Plan: ${client.plan === 'premium' ? 'Premium' : 'Basic'} \(${client.plan === 'premium' ? '547' : '347'}/mo\)`,
    ``,
    `\ud83e\udd16 AI Agent: *${escapeMarkdown(config.agent_name || 'Default')}*`,
    `Voice: ${escapeMarkdown(config.tone || 'friendly')} / ${config.enthusiasm || 'medium'} enthusiasm`,
    `Greeting: _${escapeMarkdown(config.greeting || 'Default greeting')}_`,
    ``,
    `\u2702\ufe0f *Services:*`,
    services,
    ``,
    `\ud83d\udd50 *Operating Hours:*`,
    hours,
    ``,
    `\u2753 *FAQs (${config.faqs?.length || 0}):*`,
    faqs,
    config.special_notes ? `\n\ud83d\udcdd Notes: _${escapeMarkdown(config.special_notes)}_` : ''
  ].join('\n');
}

// ─── ROBUST REPLY HELPER ─────────────────────────────────────────
// replyWithMarkdownV2 throws if text has unescaped chars. This helper
// catches and falls back to plain reply with markdown stripped.
async function safeReplyMD(ctx, text) {
  try {
    await ctx.replyWithMarkdownV2(text);
  } catch {
    // Plain-text fallback, strip markdown markers AND escape backslashes
    // so "50\-$100" doesn't show up literally as "50\-$100"
    await ctx.reply(text.replace(/\\([_*[\]()~`>#+\-=|{}.!])/g, '$1').replace(/[*_]/g, ''));
  }
}

// ─── COMMAND HANDLERS ────────────────────────────────────────────

async function handleHelp(ctx) {
  const helpText = [
    '\ud83e\udd16 Moon Hands Admin Bot',
    '',
    '\ud83d\udca1 Quick tip: type /menu for button shortcuts to the most common actions.',
    '',
    '\ud83d\udccb CLIENT MANAGEMENT',
    '/clients \u2014 List all clinics',
    '/viewconfig <clinic-id> \u2014 View full config',
    '',
    '\ud83c\udd95 ONBOARDING APPROVALS',
    '/pendingonboarding \u2014 List pending clinic submissions',
    '/approveclinic <submission-id> \u2014 Approve & create clinic',
    '/rejectclinic <submission-id> [reason] \u2014 Reject submission',
    '',
    '\u2702\ufe0f SERVICES',
    '/addservice <clinic> "Name" $price durationMin',
    '  \u2192 /addservice glow "Bridal Package" $500 180',
    '  \u2192 range price: /addservice glow "Consultation" "$50-$100" 60',
    '/updateprice <clinic> "Service" $newPrice',
    '  \u2192 /updateprice glow "Hair Cut" $75  (or "$50-$100")',
    '/removeservice <clinic> "Service Name"',
    '',
    '\ud83d\udd50 HOURS & FAQ',
    '/updatehours <clinic> <day> HH:MM HH:MM',
    '  \u2192 /updatehours glow Saturday 09:00 17:00',
    '/addfaq <clinic> "Question?" | "Answer"',
    '  \u2192 /addfaq glow "Parking?" | "Free at rear"',
    '/removefaq <clinic> <number>',
    '',
    '\ud83c\udfad BRAND VOICE',
    '/updatevoice <clinic> <field> <value>',
    '  Fields: name, greeting, tone, enthusiasm, notes',
    '  \u2192 /updatevoice glow greeting "Hey there!"',
    '',
    '\u23f8\ufe0f STATUS',
    '/pause <clinic> \u2014 Stop AI responses',
    '/resume <clinic> \u2014 Resume AI',
    '',
    '\ud83d\udcb0 BILLING',
    '/billing \u2014 All clinics: payment status & due dates',
    '/markpaid <slug> <amount> [YYYY-MM] \u2014 Record payment received',
    '  \u2192 /markpaid pixelvault 347 2026-09',
    '/setbilling <slug> <day> <amount> \u2014 Set billing cycle',
    '  \u2192 /setbilling pixelvault 15 547',
    '/suspend <slug> \u2014 Stop bot replies (non-payment)',
    '  \u2192 /suspend pixelvault',
    '/unsuspend <slug> \u2014 Resume bot replies + set active',
    '  \u2192 /unsuspend pixelvault',
    '',
    '\ud83d\udcca REPORTS',
    '/usage <clinic> \u2014 Today\'s usage',
    '/costs - per-clinic cost and margin report (MTD)',
    '',
    '\ud83d\udee1\ufe0f SECURITY',
    '/security \u2014 Security dashboard',
    '/threats \u2014 Active threats',
    '/authlog \u2014 Failed logins (1h)',
    '',
    '\ud83e\uddea SAMPLES',
    '/testalerts \u2014 Fire all sample message types here',
    '',
    '\ud83d\udd27 SYSTEM',
    '/debug \u2014 Server diagnostics',
    '/health \u2014 System status',
    '/testnotify <slug> \u2014 Send a test notification to a clinic',
    '/notiflog \u2014 Last 10 notification delivery receipts',
    '',
    '\u26a0\ufe0f Only you can use these commands.',
  ].join('\n');

  await ctx.reply(helpText);
}

async function handleClients(ctx) {
  try {
    // SECURITY: Deliberately NOT selecting whatsapp_number
    // to prevent cross-clinic PII exposure
    const { data: clients, error } = await db.supabase
      .from('clients')
      .select('id, slug, name, status')
      .order('created_at', { ascending: true });

    if (error) {
      console.error('[TELEGRAM /clients] DB Error:', error.message);
      return ctx.reply('⚠️ Unable to load clinics. Please try again later.');
    }

    if (!clients || clients.length === 0) {
      return ctx.reply('No clients found.');
    }

    // Build inline keyboard with clinic buttons (2 per row)
    const { Markup } = require('telegraf');
    const buttons = [];
    for (let i = 0; i < clients.length; i += 2) {
      const row = [];
      const c1 = clients[i];
      const status1 = c1.status === 'active' ? '✅' : c1.status === 'paused' ? '⏸' : '⚡';
      row.push(Markup.button.callback(`${status1} ${c1.name}`, `clinic_menu:${c1.slug}`));
      if (clients[i + 1]) {
        const c2 = clients[i + 1];
        const status2 = c2.status === 'active' ? '✅' : c2.status === 'paused' ? '⏸' : '⚡';
        row.push(Markup.button.callback(`${status2} ${c2.name}`, `clinic_menu:${c2.slug}`));
      }
      buttons.push(row);
    }

    await ctx.reply(
      `📋 Select a clinic to manage:

${clients.length} clinic(s) total`,
      Markup.inlineKeyboard(buttons)
    );
  } catch (err) {
    console.error('[TELEGRAM /clients] Error:', err.message);
    ctx.reply('⚠️ Unable to process your request. Please try again later.');
  }
}

// ─── CLINIC ACTION MENU ──────────────────────────────────────────
// Shows per-clinic action buttons when a clinic is selected

async function showClinicMenu(ctx, slug) {
  const { Markup } = require('telegraf');
  const client = await db.getClientBySlug(slug);
  if (!client) {
    return ctx.reply(`❌ Clinic "${slug}" not found.`, Markup.inlineKeyboard([
      [Markup.button.callback('🔙 Back to Clinics', 'menu_clients')]
    ]));
  }

  const statusEmoji = client.status === 'active' ? '✅' : client.status === 'paused' ? '⏸' : '⚡';

  const keyboard = Markup.inlineKeyboard([
    [
      Markup.button.callback('⚙️ View Config', `clinic_viewconfig:${slug}`),
      Markup.button.callback('📈 Usage', `clinic_usage:${slug}`),
    ],
    [
      Markup.button.callback('➕ Add Service', `clinic_addservice:${slug}`),
      Markup.button.callback('💰 Update Price', `clinic_updateprice:${slug}`),
    ],
    [
      Markup.button.callback('⏸ Pause', `clinic_pause:${slug}`),
      Markup.button.callback('▶️ Resume', `clinic_resume:${slug}`),
    ],
    [
      Markup.button.callback('🕐 Hours', `clinic_hours:${slug}`),
      Markup.button.callback('❓ FAQ', `clinic_faq:${slug}`),
      Markup.button.callback('🎤 Voice', `clinic_voice:${slug}`),
    ],
    [
      Markup.button.callback('🔙 Back to Clinics', 'menu_clients'),
    ],
  ]);

  // SECURITY: Do NOT expose whatsapp_number in Telegram UI
  await ctx.editMessageText(
    `${statusEmoji} *${client.name}* (${slug})
` +
    `Status: ${client.status}

` +
    `Select an action:`,
    { parse_mode: 'Markdown', ...keyboard }
  );
}


async function handleViewConfig(ctx, providedSlug = null) {
  // Parse slug from message text or use provided slug from menu callback
  const slug = providedSlug || (() => {
    const msgText = ctx.message?.text || '';
    const parts = msgText.split(/\s+/);
    return parts.length >= 2 ? parts[1].trim() : '';
  })();
  if (!slug) {
    return ctx.reply('⚠️ Usage: /viewconfig <slug>\n\nExample: /viewconfig pixelvault\n\nUse /clients to see all slugs.');
  }

  const client = await db.getClientBySlug(slug);
  if (!client) {
    return ctx.reply(`❌ Client "${slug}" not found. Use /clients to see all.`);
  }

  const config = await db.getClientConfig(client.id);
  const text = formatConfig(config, client);

  // Split if too long for Telegram
  const replyText = text.length > 4000 ? text.substring(0, 4000) + '\n\n... (truncated)' : text;
  try {
    await ctx.replyWithMarkdownV2(replyText);
  } catch {
    // Fallback: strip markdown AND escape backslashes, then send plain text
    await ctx.reply(replyText.replace(/\\([_*[\]()~`>#+\-=|{}.!])/g, '$1').replace(/[*_]/g, ''));
  }
}

async function handleAddService(ctx) {
  // Parse: /addservice <slug> "Service Name" <price> <duration>
  // Price can be fixed ($350) or a range ("$50-$100"), ranges may be quoted.
  const { normalizePrice } = require('../../utils/price');
  const args = ctx.message.text.split(/\s+/);
  if (args.length < 5) {
    return ctx.reply(
      '\u26a0\ufe0f Usage: /addservice <slug> "Service Name" <price> <duration>\n\n' +
      'Examples:\n' +
      '/addservice pixelvault "HIFU Treatment" $350 60\n' +
      '/addservice pixelvault "Consultation" "$50-$100" 60\n\n' +
      'Note: Price can be a fixed amount or a quoted range "$50-$100". Duration is in minutes.'
    );
  }

  const slug = args[1];
  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`\u274c Client "${slug}" not found. Use /clients to see all slugs.`);

  // Parse quoted service name + price (optionally quoted, ranges allowed) + duration
  const raw = ctx.message.text.replace(`/addservice ${slug} `, '');
  const match = raw.match(/[\u201C"]([^\u201D"]+)[\u201D"]\s+[\u201C"']?\$?(\d+(?:\s*[-\u2013\u2014]\s*\$?\d+)?)[\u201D"']?\s+(\d+)/);
  if (!match) {
    return ctx.reply(
      '\u26a0\ufe0f Format: /addservice <slug> "Service Name" <price> <duration>\n\n' +
      `Your input: ${raw.substring(0, 60)}\n\n` +
      'Tips:\n' +
      '1. Use straight quotes: "Service Name" (not curly quotes)\n' +
      '2. Price can be fixed ($350) or a range ("$50-$100", quote it)\n' +
      '3. Duration is in minutes: 60\n\n' +
      'Example: /addservice pixelvault "HIFU Treatment" $350 60'
    );
  }

  const [, name, rawPrice, duration] = match;
  const price = normalizePrice(rawPrice);
  if (!price) {
    return ctx.reply(`\u274c Could not understand the price "${rawPrice}". Use a fixed amount ($350) or a range ("$50-$100").`);
  }

  const result = await db.addService(client.id, {
    name: name.trim(),
    price,
    duration: parseInt(duration),
    description: ''
  });

  if (result.success) {
    await safeReplyMD(ctx,
      `\u2705 *Change Request Received*\n\n` +
      `Client: ${escapeMarkdown(client.name)}\n` +
      `Action: Add Service\n` +
      `Service: ${escapeMarkdown(name)}\n` +
      `Price: ${escapeMarkdown(price)}\n` +
      `Duration: ${duration}min\n\n` +
      `\u2705 *Live immediately* \u2014 the bot now uses this for all new patient messages.`
    );
    // Audit record only (change is already live)
    await db.supabase.from('pending_changes').insert({
      client_id: client.id,
      action: 'add_service',
      payload: { name, price, duration },
      requested_by: ctx.from.id,
      status: 'pending'
    });
  } else {
    await ctx.reply(`\u274c Error: ${result.error}`);
  }
}

async function handleUpdatePrice(ctx) {
  const args = ctx.message.text.split(/\s+/);
  if (args.length < 4) {
    return ctx.reply('\u26a0\ufe0f Usage: `/updateprice <client-id> "Service" <new-price>`\nExample: `/updateprice clinic "Hair Cut" $75`');
  }

  const slug = args[1];
  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`\u274c Client "${slug}" not found. Use /clients to see all slugs.`);

  const raw = ctx.message.text.replace(`/updateprice ${slug} `, '');
  // Support straight/curly quotes + fixed or range price (range may be quoted)
  const { normalizePrice } = require('../../utils/price');
  const match = raw.match(/[\u201C"]([^\u201D"]+)[\u201D"]\s+[\u201C"']?\$?(\d+(?:\s*[-\u2013\u2014]\s*\$?\d+)?)[\u201D"']?/);
  if (!match) {
    return ctx.reply(
      '\u26a0\ufe0f Format: /updateprice <slug> "Service" <price>\n\n' +
      'Examples:\n' +
      '/updateprice pixelvault "HIFU Treatment" $299\n' +
      '/updateprice pixelvault "Consultation" "$50-$100"\n\n' +
      `Your input: ${raw.substring(0, 60)}`
    );
  }

  const [, serviceName, rawPrice] = match;
  const newPrice = normalizePrice(rawPrice);
  if (!newPrice) {
    return ctx.reply(`\u274c Could not understand the price "${rawPrice}". Use a fixed amount ($299) or a range ("$50-$100").`);
  }

  const result = await db.updateServicePrice(client.id, serviceName, newPrice);

  if (result.success) {
    await safeReplyMD(ctx,
      `\u2705 *Change Request Received*\n\n` +
      `Client: ${escapeMarkdown(client.name)}\n` +
      `Action: Update Price\n` +
      `Service: ${escapeMarkdown(serviceName)}\n` +
      `New Price: ${escapeMarkdown(newPrice)}\n\n` +
      `\u2705 *Live immediately* \u2014 the bot now uses this for all new patient messages.`
    );
    await db.supabase.from('pending_changes').insert({
      client_id: client.id,
      action: 'update_price',
      payload: { service_name: serviceName, new_price: newPrice },
      requested_by: ctx.from.id,
      status: 'pending'
    });
  } else {
    await ctx.reply(`\u274c Error: ${result.error}`);
  }
}

async function handleRemoveService(ctx) {
  const args = ctx.message.text.split(/\s+/);
  if (args.length < 3) {
    return ctx.reply('\u26a0\ufe0f Usage: `/removeservice <client-id> "Service Name"`');
  }

  const slug = args[1];
  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`\u274c Client "${slug}" not found. Use /clients to see all slugs.`);

  const raw = ctx.message.text.replace(`/removeservice ${slug} `, '');
  // Support both straight quotes (") and curly/smart quotes (")
  const match = raw.match(/[\u201C"]([^\u201D"]+)[\u201D"]/);
  if (!match) {
    return ctx.reply(
      '\u26a0\ufe0f Format: /removeservice <slug> "Service Name"\n\n' +
      'Example: /removeservice pixelvault "HIFU Treatment"\n\n' +
      `Your input: ${raw.substring(0, 60)}`
    );
  }

  const serviceName = match[1];
  const result = await db.removeService(client.id, serviceName);

  if (result.success) {
    await safeReplyMD(ctx,
      `\u2705 *Service Removed*\n\n` +
      `Client: ${escapeMarkdown(client.name)}\n` +
      `Removed: ${escapeMarkdown(serviceName)}`
    );
  } else {
    await ctx.reply(`\u274c Error: ${result.error}`);
  }
}

async function handleUpdateHours(ctx) {
  const args = ctx.message.text.split(/\s+/);
  if (args.length < 5) {
    return ctx.reply('\u26a0\ufe0f Usage: `/updatehours <client-id> <day> <HH:MM> <HH:MM>`\nExample: `/updatehours clinic Saturday 08:00 14:00`');
  }

  const [_, slug, day, openTime, closeTime] = args;
  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`\u274c Client "${slug}" not found. Use /clients to see all slugs.`);

  const result = await db.updateOperatingHours(client.id, day, openTime, closeTime);

  if (result.success) {
    await safeReplyMD(ctx,
      `\u2705 *Hours Updated*\n\n` +
      `Client: ${escapeMarkdown(client.name)}\n` +
      `Day: ${escapeMarkdown(day)}\n` +
      `Hours: ${escapeMarkdown(openTime)} \u2013 ${escapeMarkdown(closeTime)}`
    );
  } else {
    await ctx.reply(`\u274c Error: ${result.error}`);
  }
}

// v2.5.25 (A-1): admin direct-apply for the clinic's booking preferences
// (same-day on/off, min notice, max advance). Clinic self-service path is
// /req_booking → change request → Moon Hands approval → same helper.
async function handleSetBooking(ctx) {
  const args = ctx.message.text.split(/\s+/);
  if (args.length < 4) {
    return ctx.reply('⚠️ Usage: `/setbooking <slug> <setting> <value>`\n\nSettings:\n• `booking_allow_same_day`, on/off\n• `booking_min_notice_hours`, 0-48\n• `booking_max_advance_days`, 1-90\n\nExample: `/setbooking spine-co-chiropractic-demo booking_allow_same_day off`', { parse_mode: 'Markdown' });
  }

  const [_, slug, field, value] = args;
  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`❌ Client "${slug}" not found. Use /clients to see all slugs.`);

  const result = await db.updateBookingSettings(client.id, field, value);

  if (result.success) {
    const shown = result.value === true ? 'ON' : result.value === false ? 'OFF' : result.value;
    await safeReplyMD(ctx,
      `✅ *Booking Setting Updated*\n\n` +
      `Client: ${escapeMarkdown(client.name)}\n` +
      `Setting: ${escapeMarkdown(result.field)}\n` +
      `New value: ${escapeMarkdown(shown)}\n\n` +
      `Live from the next patient message\\.`
    );
  } else {
    await ctx.reply(`❌ Error: ${result.error}`);
  }
}

async function handleAddFaq(ctx) {
  const args = ctx.message.text.split(/\s+/);
  if (args.length < 3) {
    return ctx.reply('\u26a0\ufe0f Usage: `/addfaq <client-id> Question? | Answer`\nExample: `/addfaq clinic "Parking?" | Yes, free!`');
  }

  const slug = args[1];
  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`\u274c Client "${slug}" not found. Use /clients to see all slugs.`);

  const raw = ctx.message.text.replace(`/addfaq ${slug} `, '');
  const parts = raw.split(/\s*\|\s*/, 2);
  if (parts.length !== 2) {
    return ctx.reply('\u26a0\ufe0f Use `|` to separate question and answer.\nExample: `/addfaq clinic "Hours?" | Mon-Fri 9-6`');
  }

  // Strip both straight quotes (") and curly/smart quotes (") from question
  const question = parts[0].replace(/^[\u201C"]/, '').replace(/[\u201D"]$/g, '').trim();
  const answer = parts[1].trim();

  const result = await db.addFaq(client.id, question, answer);

  if (result.success) {
    await safeReplyMD(ctx,
      `\u2705 *FAQ Added*\n\n` +
      `Client: ${escapeMarkdown(client.name)}\n` +
      `Q: ${escapeMarkdown(question)}\n` +
      `A: ${escapeMarkdown(answer)}`
    );
  } else {
    await ctx.reply(`\u274c Error: ${result.error}`);
  }
}

async function handleRemoveFaq(ctx) {
  const args = ctx.message.text.split(/\s+/);
  if (args.length < 3) {
    return ctx.reply('\u26a0\ufe0f Usage: `/removefaq <client-id> <number>`\nExample: `/removefaq clinic 2`');
  }

  const [_, slug, numStr] = args;
  const index = parseInt(numStr) - 1;
  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`\u274c Client "${slug}" not found. Use /clients to see all slugs.`);

  const result = await db.removeFaq(client.id, index);

  if (result.success) {
    await ctx.reply(`\u2705 FAQ #${index + 1} removed for ${client.name}`);
  } else {
    await ctx.reply(`\u274c Error: ${result.error}`);
  }
}

async function handleUpdateVoice(ctx) {
  const args = ctx.message.text.split(/\s+/);
  if (args.length < 4) {
    return ctx.reply(
      '\u26a0\ufe0f Usage: `/updatevoice <client-id> <field> <value>`\n' +
      'Fields: `name`, `greeting`, `tone`, `enthusiasm`, `notes`\n' +
      'Example: `/updatevoice clinic greeting "Hey! Welcome!"`'
    );
  }

  const slug = args[1];
  const field = args[2].toLowerCase();
  // Strip both straight quotes (") and curly/smart quotes (") from value
  const value = args.slice(3).join(' ').replace(/^[\u201C"]/, '').replace(/[\u201D"]$/g, '');

  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`\u274c Client "${slug}" not found. Use /clients to see all slugs.`);

  const result = await db.updateBrandVoice(client.id, field, value);

  if (result.success) {
    await safeReplyMD(ctx,
      `\u2705 *Voice Updated*\n\n` +
      `Client: ${escapeMarkdown(client.name)}\n` +
      `Field: ${escapeMarkdown(field)}\n` +
      `Value: ${escapeMarkdown(value)}`
    );
  } else {
    await ctx.reply(`\u274c Error: ${result.error}`);
  }
}

async function handlePause(ctx, providedSlug = null) {
  const slug = providedSlug || (() => {
    const msgText = ctx.message?.text || '';
    const parts = msgText.split(/\s+/);
    return parts.length >= 2 ? parts[1].trim() : '';
  })();
  if (!slug) return ctx.reply('\u26a0\ufe0f Usage: `/pause <slug>`\n\nExample: /pause pixelvault\n\nUse /clients to see all slugs.');

  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`\u274c Client "${slug}" not found. Use /clients to see all slugs.`);

  const result = await db.pauseClient(client.id);
  if (result.success) {
    const msg = `\u23f8\ufe0f *AI Agent Paused*\n\nClient: ${escapeMarkdown(client.name)}\nStatus: \u23f8\ufe0f PAUSED\nThe AI will no longer respond to calls or messages.`;
    try {
      await ctx.replyWithMarkdownV2(msg);
    } catch {
      await ctx.reply(msg.replace(/\\([_*[\]()~`>#+\-=|{}.!])/g, '$1').replace(/[*_]/g, ''));
    }
  } else {
    await ctx.reply(`\u274c Error: ${result.error}`);
  }
}

async function handleResume(ctx, providedSlug = null) {
  const slug = providedSlug || (() => {
    const msgText = ctx.message?.text || '';
    const parts = msgText.split(/\s+/);
    return parts.length >= 2 ? parts[1].trim() : '';
  })();
  if (!slug) return ctx.reply('\u26a0\ufe0f Usage: `/resume <slug>`\n\nExample: /resume pixelvault\n\nUse /clients to see all slugs.');

  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`\u274c Client "${slug}" not found. Use /clients to see all slugs.`);

  const result = await db.resumeClient(client.id);
  if (result.success) {
    const msg = `\u25b6\ufe0f *AI Agent Resumed*\n\nClient: ${escapeMarkdown(client.name)}\nStatus: \ud83d\udd12 ACTIVE\nThe AI is now live and responding.`;
    try {
      await ctx.replyWithMarkdownV2(msg);
    } catch {
      await ctx.reply(msg.replace(/\\([_*[\]()~`>#+\-=|{}.!])/g, '$1').replace(/[*_]/g, ''));
    }
  } else {
    await ctx.reply(`\u274c Error: ${result.error}`);
  }
}

async function handleUsage(ctx, providedSlug = null) {
  const slug = providedSlug || (() => {
    const text = ctx.message?.text || '';
    const parts = text.split(/\s+/);
    return parts.length >= 2 ? parts[1].trim() : '';
  })();
  if (!slug) return ctx.reply('⚠️ Usage: /usage <slug>\n\nExample: /usage pixelvault\n\nUse /clients to see all slugs.');

  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`❌ Client "${slug}" not found. Use /clients to see available slugs.`);

  // v2.5.25 (A-3): SG calendar day, matches incrementDailyUsage's bucket
  const today = require('../../utils/date-helpers').getTodaySG();
  const usage = await db.getDailyUsage(today);
  const clientUsage = usage.find(u => u.client_id === client.id);

  if (!clientUsage) {
    return ctx.reply(`📊 No usage recorded for ${client.name} today.\n\nThis is normal — usage data appears after the first patient message.`);
  }

  const waLimit = client.plan === 'premium' ? 5000 : 1000;
  const total = clientUsage.whatsapp_messages || 0;
  const waPct = Math.round((total / waLimit) * 100);
  const status = (pct) => pct > 100 ? '🔴' : pct > 80 ? '🟡' : '🟢';

  // Moon Hands admin sees the internal split (template = free, AI = payable).
  // Clinic staff see ONLY the total, the hardcoded/AI split is never exposed to clinics.
  // so message value stays flat and Premium (unlimited) remains the obvious upgrade.
  const isRequesterAdmin = ctx.from && String(ctx.from.id) === String(process.env.TELEGRAM_ADMIN_CHAT_ID);

  const lines = [
    `📊 Usage: ${client.name}`,
    `Date: ${today}`,
    ``,
    `💬 WhatsApp: ${total} / ${waLimit} msgs (${waPct}%) ${status(waPct)}`,
  ];
  if (isRequesterAdmin) {
    const hardcoded = clientUsage.hardcoded_messages || 0;
    const ai = clientUsage.ai_messages || 0;
    lines.push(`   ├ 📌 Template (free): ${hardcoded}`);
    lines.push(`   └ 🤖 AI-powered (payable): ${ai}`);
    lines.push(`💰 AI cost today: $${clientUsage.cost?.toFixed(2) || '0.00'}`);
  }
  // v2.5.44 (Ash UVT, 17 Dec): the daily_usage.bookings column is dead —
  // incrementDailyUsage has never written it, so /usage always showed
  // "Bookings: 0" even on days with approvals. Count same-day bookings from
  // the source of truth instead: appointment rows created today (SG day,
  // same bucket as the usage counters), any status.
  let bookingsToday = 0;
  try {
    const sgDayStart = new Date(`${today}T00:00:00+08:00`);
    const sgDayEnd = new Date(sgDayStart.getTime() + 24 * 3600e3);
    const { count, error: countErr } = await db.supabase
      .from('appointments')
      .select('id', { count: 'exact', head: true })
      .eq('client_id', client.id)
      .gte('created_at', sgDayStart.toISOString())
      .lt('created_at', sgDayEnd.toISOString());
    if (countErr) throw countErr;
    bookingsToday = count || 0;
  } catch (countEx) {
    console.error('[USAGE] bookings count failed:', countEx.message);
  }
  lines.push(`📅 Bookings today: ${bookingsToday}`);

  await ctx.reply(lines.join('\n'));
}

// ─── COST & MARGIN REPORT (Moon Hands admin eyes only) ───────────
// v2.5.41 (Ash): per-clinic unit economics, month-to-date. Sources:
// daily_usage (WhatsApp replies + tracked AI cost), reminder-template
// flags on appointments, plan rate card via utils/cost-model. NEVER
// expose to clinic staff; this is our COGS and margin.
async function handleCosts(ctx) {
  try {
    const { RATES, computeClinicCost } = require('../../utils/cost-model');
    const today = require('../../utils/date-helpers').getTodaySG();
    const monthStart = `${today.slice(0, 7)}-01`;
    const monthLabel = today.slice(0, 7);

    const clients = (await db.getAllClients()).filter(c => c.active !== false);
    const { data: usageRows, error: usageErr } = await db.supabase
      .from('daily_usage')
      .select('client_id, whatsapp_messages, ai_messages, hardcoded_messages, cost')
      .gte('date', monthStart);
    if (usageErr) throw new Error(usageErr.message);
    const { data: appts, error: apptErr } = await db.supabase
      .from('appointments')
      .select('client_id, reminder_24h_sent, reminder_1h_sent, followup_48h_sent')
      .gte('appointment_date', monthStart);
    if (apptErr) throw new Error(apptErr.message);

    const usageByClient = {};
    for (const r of usageRows || []) {
      const u = usageByClient[r.client_id] || (usageByClient[r.client_id] = { wa: 0, ai: 0, hc: 0, cost: 0 });
      u.wa += r.whatsapp_messages || 0;
      u.ai += r.ai_messages || 0;
      u.hc += r.hardcoded_messages || 0;
      u.cost += Number(r.cost) || 0;
    }
    const templatesByClient = {};
    for (const a of appts || []) {
      const n = (a.reminder_24h_sent ? 1 : 0) + (a.reminder_1h_sent ? 1 : 0) + (a.followup_48h_sent ? 1 : 0);
      templatesByClient[a.client_id] = (templatesByClient[a.client_id] || 0) + n;
    }

    const lines = [`💰 Cost report, MTD ${monthLabel} (S$)`, ''];
    let totRev = 0; let totCost = 0;
    for (const c of clients) {
      const u = usageByClient[c.id] || { wa: 0, ai: 0, hc: 0, cost: 0 };
      const k = computeClinicCost({
        plan: c.plan || 'basic',
        numbers: 1,
        serviceMessages: u.wa,
        utilityTemplates: templatesByClient[c.id] || 0,
        aiCostUsd: u.cost,
      });
      totRev += k.revenueSgd; totCost += k.totalSgd;
      lines.push(
        `🏥 ${c.name} (${c.plan || 'basic'})`,
        `   Revenue S$${k.revenueSgd} | cost S$${k.totalSgd.toFixed(0)} | profit S$${k.profitSgd.toFixed(0)} (${k.marginPct}%)`,
        `   BSP S$${k.bspSgd.toFixed(0)} + WhatsApp S$${(k.waServiceSgd + k.waUtilitySgd).toFixed(2)} + AI S$${k.aiSgd.toFixed(2)}`,
        `   ${u.wa} replies (${u.ai} AI / ${u.hc} template) + ${templatesByClient[c.id] || 0} reminder templates`,
        ''
      );
    }
    lines.push(`Portfolio: revenue S$${totRev} | cost S$${totCost.toFixed(0)} | profit S$${(totRev - totCost).toFixed(0)}`);
    lines.push(`Rates: BSP EUR${RATES.BSP_EUR_PER_NUMBER}/number, utility US$${RATES.META_UTILITY_USD}/msg, service free ${RATES.SERVICE_FREE_PER_NUMBER}/number/mo, FX ${RATES.EUR_SGD}/${RATES.USD_SGD}`);
    await ctx.reply(lines.join('\n'));
  } catch (err) {
    console.error('[COSTS] report failed:', err.message);
    await ctx.reply(`⚠️ Cost report failed: ${err.message}`);
  }
}

async function handleHealth(ctx) {
  const checks = await db.getRecentHealthChecks(24);
  if (!checks.length) {
    return ctx.reply('\ud83c\udfe5 No health data available yet.');
  }

  const latest = {};
  checks.forEach(c => {
    if (!latest[c.service] || c.checked_at > latest[c.service].checked_at) {
      latest[c.service] = c;
    }
  });

  const lines = ['\ud83c\udfe5 *System Health \(last 24h\)*\n'];
  Object.values(latest).forEach(c => {
    const emoji = c.status === 'healthy' ? '\u2705' : c.status === 'degraded' ? '\u26a0\ufe0f' : '\ud83d\udd34';
    lines.push(`${emoji} ${escapeMarkdown(c.service)} \u2013 ${escapeMarkdown(c.status)} \(${c.latency_ms}ms\)`);
  });

  const issues = checks.filter(c => c.status !== 'healthy').length;
  lines.push(`\nTotal issues: ${issues}`);

  await safeReplyMD(ctx, lines.join('\n'));
}

// ─── SECURITY COMMANDS ───────────────────────────────────────────

async function handleSecurity(ctx) {
  // v2.2.3: read security_events directly. The security_dashboard VIEW this
  // used before does not exist in the database, /security silently showed
  // "baselines building" forever.
  try {
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data: events, error } = await db.supabase
      .from('security_events')
      .select('event_type, severity, created_at')
      .gte('created_at', dayAgo)
      .limit(500);
    if (error) throw new Error(error.message);

    const rows = events || [];
    const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
    const byType = {};
    for (const e of rows) {
      bySeverity[e.severity] = (bySeverity[e.severity] || 0) + 1;
      byType[e.event_type] = (byType[e.event_type] || 0) + 1;
    }

    const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { data: failedAuth } = await db.supabase
      .from('failed_auth_attempts')
      .select('id')
      .gte('timestamp', hourAgo)
      .limit(500);

    const lines = [
      '🛡️ *Security Dashboard*',
      '',
      `Events 24h: ${rows.length}`,
      `Critical: ${bySeverity.critical || 0} ${bySeverity.critical ? '🚨' : '✅'}`,
      `High: ${bySeverity.high || 0} ${bySeverity.high ? '🔴' : '✅'}`,
      `Medium: ${bySeverity.medium || 0}`,
      `Low: ${bySeverity.low || 0}`,
      `Failed auth 1h: ${(failedAuth || []).length}`,
      ''
    ];
    const topTypes = Object.entries(byType).sort((a, b) => b[1] - a[1]).slice(0, 5);
    if (topTypes.length) {
      lines.push('*Top event types:*');
      for (const [t, n] of topTypes) lines.push(`  • ${escapeMarkdown(t)}: ${n}`);
      lines.push('');
    }
    lines.push((bySeverity.critical || bySeverity.high)
      ? '⚠️ Use /threats to review high-severity events'
      : '✅ All clear');
    await safeReplyMD(ctx, lines.join('\n'));
  } catch (err) {
    console.error('[TELEGRAM /security] Error:', err.message);
    ctx.reply('⚠️ Could not load security dashboard: ' + err.message);
  }
}

async function handleThreats(ctx) {
  // v2.2.3: query security_events (real table), active_threats never existed.
  try {
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const { data: threats, error } = await db.supabase
      .from('security_events')
      .select('event_type, severity, actor, target, details, created_at')
      .in('severity', ['high', 'critical'])
      .gte('created_at', weekAgo)
      .order('created_at', { ascending: false })
      .limit(10);
    if (error) throw new Error(error.message);

    if (!threats || threats.length === 0) {
      return ctx.reply('✅ No high-severity security events in the last 7 days. All clear!');
    }

    const lines = [`🚨 *High-Severity Events (${threats.length}, 7d)*\n`];

    threats.forEach((t, i) => {
      const emoji = t.severity === 'critical' ? '🚨' : '🔴';
      // details column is TEXT, writers store serialized JSON; parse it back.
      let det = t.details;
      if (typeof det === 'string') { try { det = JSON.parse(det || '{}'); } catch { det = {}; } }
      const desc = (det && det.description) ? String(det.description) : '(no description)';
      lines.push(`${emoji} *${i + 1}. ${escapeMarkdown(t.event_type || 'event')}* \(${t.severity}\)`);
      lines.push(`   ${escapeMarkdown(desc.substring(0, 80))}`);
      lines.push(`   ${new Date(t.created_at).toLocaleString('en-SG')} – actor: ${escapeMarkdown(String(t.actor || '?'))}`);
      lines.push('');
    });

    await safeReplyMD(ctx, lines.join('\n'));
  } catch (err) {
    ctx.reply('⚠️ Could not fetch threats: ' + err.message);
  }
}

async function handleAuthLog(ctx) {
  try {
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { data: attempts } = await db.supabase
      .from('failed_auth_attempts')
      .select('*')
      .gte('timestamp', hourAgo)
      .order('timestamp', { ascending: false })
      .limit(10);

    if (!attempts || attempts.length === 0) {
      return ctx.reply('\u2705 No failed auth attempts in the last hour.');
    }

    const lines = [`\ud83d\udd10 *Failed Auth Attempts \(${attempts.length} in 1h\)*\n`];
    
    attempts.forEach(a => {
      lines.push(`\u2022 ${escapeMarkdown(a.identifier || 'unknown')} \(${a.attempt_type}\)`);
      lines.push(`  IP: ${escapeMarkdown(a.source_ip || 'N/A')} \u2013 ${a.failure_reason}`);
    });

    await safeReplyMD(ctx, lines.join('\n'));
  } catch (err) {
    ctx.reply('\u26a0\ufe0f Could not fetch auth log: ' + err.message);
  }
}

async function handleDebug(ctx) {
  try {
    const mem = process.memoryUsage();
    const uptime = Math.floor(process.uptime() / 60);
    const lines = [
      '\ud83d\udd27 Debug Info',
      '',
      `Uptime: ${uptime}min`,
      `Memory: ${Math.round(mem.heapUsed / 1024 / 1024)}MB / ${Math.round(mem.heapTotal / 1024 / 1024)}MB`,
      `Node: ${process.version}`,
      `Platform: ${process.platform}`,
    ];
    await ctx.reply(lines.join('\n'));
  } catch (err) {
    ctx.reply('\u26a0\ufe0f Debug error: ' + err.message);
  }
}


// ─── SAMPLE ALERTS (/testalerts) ─────────────────────────────────
// Fires the full sample message catalogue to the admin chat so the
// owner can review every Telegram message type. Admin-only.
async function handleTestAlerts(ctx) {
  const { SAMPLES } = require('../sample-alerts');
  await ctx.reply(`🧪 Firing ${SAMPLES.length} sample messages... (about ${Math.ceil(SAMPLES.length * 0.7)}s)`);
  await ctx.reply(`🧪 *SAMPLE ALERT RUN — ${SAMPLES.length} message types*
Synced 2026-11-13 (v2.5.0): chiro + aesthetic fixtures, alt-time flow, delivery-failure escalation, demo-config alert, onboarding cards.`,
    { parse_mode: 'Markdown' }).catch(() => {});
  for (let i = 0; i < SAMPLES.length; i++) {
    const s = SAMPLES[i];
    // v2.5.0: tolerate slug/label entries, previously printed "undefined"
    const text = `[${i + 1}/${SAMPLES.length}] ${s.name || s.label || s.slug || 'SAMPLE'}

${s.text}`;
    const opts = { parse_mode: 'Markdown' };
    if (s.reply_markup) opts.reply_markup = s.reply_markup;
    try {
      await ctx.reply(text, opts);
    } catch {
      const fallbackOpts = {};
      if (s.reply_markup) fallbackOpts.reply_markup = s.reply_markup;
      await ctx.reply(text.replace(/[*_`]/g, ''), fallbackOpts);
    }
    await new Promise(r => setTimeout(r, 700)); // stay under Telegram rate limits
  }
  await ctx.reply('🧪 END OF SAMPLE RUN');
}

// ─── BILLING COMMANDS ────────────────────────────────────────────

async function handleBilling(ctx) {
  const isAdmin = ctx.from && String(ctx.from.id) === String(process.env.TELEGRAM_ADMIN_CHAT_ID);
  if (!isAdmin) {
    return ctx.reply('⚠️ Sorry, only the Moon Hands admin can use billing commands.');
  }
  try {
    const { checkAllClinics } = require('../../middleware/billing-monitor');
    const all = await checkAllClinics();
    if (!all.length) return ctx.reply('No clinics found.');

    const lines = ['💰 *BILLING STATUS*', '', `Total clinics: ${all.length}`, ''];
    for (const r of all) {
      const c = r.client;
      const planLabel = c.plan === 'premium' ? 'Premium' : 'Basic';
      const amount = c.monthly_amount || (c.plan === 'premium' ? 547 : 347);
      const emoji = r.status === 'active' ? '🟢' : r.status === 'grace_period' ? '🟡' : r.status === 'overdue' ? '🔴' : '⚫';
      lines.push(`${emoji} ${c.name} (${c.slug})`);
      lines.push(`   Plan: ${planLabel} | S$${amount}/mo`);
      if (r.daysOverdue > 0) {
        lines.push(`   Status: ${r.status} | ${r.daysOverdue} day${r.daysOverdue === 1 ? '' : 's'} overdue`);
      } else {
        lines.push(`   Status: ${r.status} | Due in ${r.daysUntilDue} day${r.daysUntilDue === 1 ? '' : 's'}`);
      }
      lines.push('');
    }
    await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' }).catch(() => ctx.reply(lines.join('\n').replace(/[*_`]/g, '')));
  } catch (err) {
    console.error('[BILLING_CMD] handleBilling error:', err.message);
    ctx.reply(`Error: ${err.message}`);
  }
}

async function handleMarkPaid(ctx) {
  const isAdmin = ctx.from && String(ctx.from.id) === String(process.env.TELEGRAM_ADMIN_CHAT_ID);
  if (!isAdmin) {
    return ctx.reply('⚠️ Sorry, only the Moon Hands admin can use billing commands.');
  }
  const args = ctx.message.text.split(' ').slice(1);
  if (args.length < 2) {
    return ctx.reply('Usage: /markpaid <slug> <amount> [YYYY-MM]\n→ /markpaid pixelvault 347 2026-09');
  }
  const [slug, amountStr, period] = args;
  const amount = parseFloat(amountStr);
  if (isNaN(amount) || amount <= 0) {
    return ctx.reply('Amount must be a positive number.');
  }
  try {
    const { getClientBySlug } = require('../../supabase/client');
    const { recordPayment } = require('../../middleware/billing-monitor');
    const client = await getClientBySlug(slug);
    if (!client) return ctx.reply(`Clinic "${slug}" not found.`);

    const now = new Date();
    const billingPeriod = period || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const result = await recordPayment(client.id, amount, 'bank_transfer', `Manual-${Date.now()}`, billingPeriod, `Recorded by admin via Telegram`);
    if (!result.success) throw new Error(result.error);

    ctx.reply(`✅ Payment recorded for ${client.name}\nAmount: S$${amount}\nPeriod: ${billingPeriod}\nStatus: Active`);
  } catch (err) {
    console.error('[BILLING_CMD] handleMarkPaid error:', err.message);
    ctx.reply(`Error: ${err.message}`);
  }
}

async function handleSetBilling(ctx) {
  const isAdmin = ctx.from && String(ctx.from.id) === String(process.env.TELEGRAM_ADMIN_CHAT_ID);
  if (!isAdmin) {
    return ctx.reply('⚠️ Sorry, only the Moon Hands admin can use billing commands.');
  }
  const args = ctx.message.text.split(' ').slice(1);
  if (args.length < 3) {
    return ctx.reply('Usage: /setbilling <slug> <day_of_month> <amount>\n→ /setbilling pixelvault 15 547');
  }
  const [slug, dayStr, amountStr] = args;
  const day = parseInt(dayStr, 10);
  const amount = parseInt(amountStr, 10);
  if (isNaN(day) || day < 1 || day > 31) {
    return ctx.reply('Billing day must be 1-31.');
  }
  if (isNaN(amount) || amount < 1) {
    return ctx.reply('Amount must be a positive number.');
  }
  try {
    const { getClientBySlug } = require('../../supabase/client');
    const { setBillingCycle } = require('../../middleware/billing-monitor');
    const client = await getClientBySlug(slug);
    if (!client) return ctx.reply(`Clinic "${slug}" not found.`);

    const result = await setBillingCycle(client.id, day, amount);
    if (!result.success) throw new Error(result.error);

    ctx.reply(`✅ Billing updated for ${client.name}\nDay of month: ${day}\nAmount: S$${amount}/mo`);
  } catch (err) {
    console.error('[BILLING_CMD] handleSetBilling error:', err.message);
    ctx.reply(`Error: ${err.message}`);
  }
}

async function handleSuspend(ctx, providedSlug = null) {
  const isAdmin = ctx.from && String(ctx.from.id) === String(process.env.TELEGRAM_ADMIN_CHAT_ID);
  if (!isAdmin) {
    return ctx.reply('⚠️ Sorry, only the Moon Hands admin can use this command.');
  }
  const slug = providedSlug || (() => {
    const msgText = ctx.message?.text || '';
    const parts = msgText.split(/\s+/);
    return parts.length >= 2 ? parts[1].trim() : '';
  })();
  if (!slug) {
    return ctx.reply('Usage: /suspend <slug>\n→ /suspend pixelvault');
  }
  try {
    const { getClientBySlug } = require('../../supabase/client');
    const { suspendClient } = require('../../middleware/billing-monitor');
    const client = await getClientBySlug(slug);
    if (!client) return ctx.reply(`Clinic "${slug}" not found.`);

    const result = await suspendClient(client.id);
    if (!result.success) throw new Error(result.error);

    ctx.reply(`⏹ ${client.name} (${slug}) has been SUSPENDED.\n\nBot auto-replies are now OFF. Patients will see "Please contact the clinic directly."\n\nTo resume: /unsuspend ${slug}`);
  } catch (err) {
    console.error('[BILLING_CMD] handleSuspend error:', err.message);
    ctx.reply(`Error: ${err.message}`);
  }
}

async function handleUnsuspend(ctx, providedSlug = null) {
  const isAdmin = ctx.from && String(ctx.from.id) === String(process.env.TELEGRAM_ADMIN_CHAT_ID);
  if (!isAdmin) {
    return ctx.reply('⚠️ Sorry, only the Moon Hands admin can use this command.');
  }
  const slug = providedSlug || (() => {
    const msgText = ctx.message?.text || '';
    const parts = msgText.split(/\s+/);
    return parts.length >= 2 ? parts[1].trim() : '';
  })();
  if (!slug) {
    return ctx.reply('Usage: /unsuspend <slug>\n→ /unsuspend pixelvault');
  }
  try {
    const { getClientBySlug } = require('../../supabase/client');
    const { unsuspendClient } = require('../../middleware/billing-monitor');
    const client = await getClientBySlug(slug);
    if (!client) return ctx.reply(`Clinic "${slug}" not found.`);

    const result = await unsuspendClient(client.id);
    if (!result.success) throw new Error(result.error);

    ctx.reply(`▶️ ${client.name} (${slug}) has been UNSUSPENDED.\n\nBot auto-replies are now ON. Payment status set to active.`);
  } catch (err) {
    console.error('[BILLING_CMD] handleUnsuspend error:', err.message);
    ctx.reply(`Error: ${err.message}`);
  }
}

// ─── NOTIFICATION OBSERVABILITY (v2.2.3) ─────────────────────────

// /testnotify <slug>, fire a REAL test notification through the multi-clinic
// sender and report exactly which chats received it. Admin-only.
async function handleTestNotify(ctx) {
  const args = (ctx.message?.text || '').split(/\s+/);
  const slug = args[1];
  if (!slug) return ctx.reply('⚠️ Usage: /testnotify <slug>\nExample: /testnotify spine-co-chiropractic-demo');
  const client = await db.getClientBySlug(slug);
  if (!client) return ctx.reply(`❌ Clinic "${slug}" not found. Use /clients to see all slugs.`);
  const { sendClinicNotification } = require('../multi-clinic-sender');
  const stamp = new Date().toLocaleString('en-SG', { timeZone: 'Asia/Singapore' });
  const result = await sendClinicNotification(client.id,
    `🧪 *TEST NOTIFICATION*\n\nClinic: ${client.name}\nSent: ${stamp}\n\nIf you see this, the notification pipeline is working.`);
  const ok = result.sentTo.length > 0 || result.adminSent;
  await ctx.reply(
    `${ok ? '✅' : '❌'} Test notification for *${client.name}*\n\n` +
    `Clinic chats reached: ${result.sentTo.length}\n` +
    `Admin copy delivered: ${result.adminSent ? 'yes' : 'no'}\n\n` +
    (ok ? 'Check the clinic Telegram chat(s) for the 🧪 message.' : 'NOTHING was delivered, check Render logs and /notiflog.'),
    { parse_mode: 'Markdown' }
  );
}

// /notiflog, last 10 delivery receipts (success AND failure). Admin-only.
async function handleNotifLog(ctx) {
  const { getDeliveryLog } = require('../multi-clinic-sender');
  const entries = await getDeliveryLog(10);
  if (!entries.length) return ctx.reply('📭 No delivery records yet.');
  const lines = ['📬 *Last notification deliveries:*', ''];
  for (const e of entries) {
    const when = new Date(e.ts).toLocaleString('en-SG', { timeZone: 'Asia/Singapore' });
    const ok = e.sent > 0 || e.adminSent;
    lines.push(`${ok ? '✅' : '❌'} ${when} — ${e.clinicName || e.clinicId}`);
    lines.push(`   clinic chats: ${e.sent}/${e.attempted} · admin: ${e.adminSent ? 'ok' : 'fail'}`);
  }
  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' }).catch(() => ctx.reply(lines.join('\n').replace(/[*_`]/g, '')));
}

// ─── EXPORT COMMAND MAP ──────────────────────────────────────────

module.exports = {
  handleHelp,
  handleClients,
  showClinicMenu,
  handleViewConfig,
  handleAddService,
  handleUpdatePrice,
  handleRemoveService,
  handleUpdateHours,
  handleSetBooking,
  handleAddFaq,
  handleRemoveFaq,
  handleUpdateVoice,
  handlePause,
  handleResume,
  handleUsage,
  handleCosts,
  handleHealth,
  handleSecurity,
  handleThreats,
  handleAuthLog,
  handleDebug,
  handleTestAlerts,
  handleBilling,
  handleMarkPaid,
  handleSetBilling,
  handleSuspend,
  handleUnsuspend,
  handleTestNotify,
  handleNotifLog,
  formatConfig,
  escapeMarkdown
};
