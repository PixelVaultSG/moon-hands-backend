/**
 * Moon Hands - Secure Webhook Server
 * Receives messages from 360dialog (WhatsApp) and VAPI (Voice)
 *
 * AUTHENTICATION ARCHITECTURE — Per-Clinic Webhook URLs:
 * Each clinic gets a unique webhook URL with embedded credentials:
 *   /webhook/whatsapp?clinic_id=ABC123&token=xyz789
 *
 * The clinic's 360dialog account posts to this URL. We validate:
 * 1. clinic_id exists in our database
 * 2. token matches the clinic's webhook_token
 * 3. clinic is active (status = 'active')
 *
 * Internal/admin endpoints use x-api-key header auth.
 * No more WEBHOOK_AUTH_REQUIRED=false hack needed.
 *
 * SECURITY-FIRST DESIGN:
 * - Per-clinic query parameter authentication
 * - DDoS protection (IP-based rate limiting)
 * - Request signature verification (HMAC) for internal endpoints
 * - Prompt injection blocking on EVERY message
 * - Input sanitization (HTML/script stripping)
 * - Request size limits (prevent DoS)
 * - Comprehensive audit logging
 */

const http = require('http');
const crypto = require('crypto');
const { handleOnboarding, activateClinic } = require('./onboarding');
const { checkMessageRate } = require('../middleware/smart-rate-limiter');
const { loopDetector } = require('../middleware/loop-protection');
const { processIncomingMessage, sanitizeInput } = require('../middleware/security');
const { generateICalFeed } = require('../utils/ical-generator');
const { resolveD360ApiKey } = require('../utils/d360-keys'); // v2.5.6 (F1): per-clinic outbound keys
const { recordMessage, recordRateLimit, recordLoop, recordError } = require('../monitoring/uptime-metrics');
const { checkLimit, trackSpend } = require('../middleware/cost-protection');
const { logEvent, getDeviceFingerprint, classifyActor } = require('../monitoring/audit-system');
const { isStaffActive, pauseBot, shouldAutoPause, notifyStaffViaWhatsApp, getResumeTimestamp } = require('../middleware/staff-takeover');

// ─── RESPONSE SANITIZER (post-process OpenAI output) ─────────────
// Strips forbidden phrases (Hello!, Welcome, etc.) that OpenAI keeps generating.
// Wrapped in try/catch so missing file doesn't crash the server.
let sanitizeResponse = (text) => text; // default no-op
let sanitizerLoaded = false;
try {
  const sanitizer = require('./ai/response-sanitizer');
  sanitizeResponse = sanitizer.sanitizeResponse || ((text) => text);
  sanitizerLoaded = true;
  console.log('[WEBHOOK] Response sanitizer loaded');
} catch (err) {
  console.error('[WEBHOOK] Response sanitizer NOT loaded, messages will NOT be sanitized:', err.message);
}

// ─── ADMIN TELEGRAM ALERTS ───────────────────────────────────────
async function sendAdminAlert(message, level = 'warning') {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!botToken || !chatId) return;
  
  const emoji = { info: '\u2139', warning: '\u26A0', critical: '\uD83D\uDD34' }[level] || '\u26A0';
  const prefix = level === 'critical' ? 'KILL SWITCH' : level === 'warning' ? 'COST ALERT' : 'RATE LIMIT';
  
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: `${emoji} *${prefix}*\n\n${message}\n\n_${new Date().toLocaleString('en-SG', { timeZone: 'Asia/Singapore' })}_`,
        parse_mode: 'Markdown'
      })
    });
  } catch (err) {
    console.error('[TELEGRAM] Failed to send admin alert:', err.message);
  }
}

// ─── DUAL-ROUTING COST ALERT ─────────────────────────────────────
// Sends cost overusage alerts to BOTH Moon Hands admin AND clinic admin
// Security alerts go to Moon Hands admin ONLY (see sendAdminAlert)

async function sendClinicCostAlert(clinicId, type, reason, isDouble = false) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return;
  
  const label = type === 'whatsapp' ? 'WhatsApp messages' : 'AI API calls';
  const tier = isDouble ? 'DOUBLE' : 'daily';
  const emoji = isDouble ? '🚨' : '⚠️';
  
  const message = [
    `${emoji} *Cost ${tier} limit reached*`,
    ``,
    `Your clinic has exceeded the ${tier} limit for ${label}.`,
    ``,
    `*Details:* ${reason}`,
    ``,
    isDouble
      ? `🔴 This is your SECOND alert. Your usage is significantly above your plan. Our team will contact you shortly to discuss your account and options.`
      : `🟡 This is a friendly heads-up. You're at your plan's daily usage limit. Service continues uninterrupted, no disruption to your patients.`,
    ``,
    `*Questions?* Contact Pixel Vault support.`,
    ``,
    `_This alert is also sent to our operations team._`,
  ].join('\n');
  
  // Try to send to clinic's Telegram chat (if configured)
  try {
    const { supabase } = require('./supabase/client');
    const { data: client } = await supabase
      .from('clients')
      .select('telegram_chat_id, name')
      .eq('id', clinicId)
      .single();
    
    if (client?.telegram_chat_id) {
      await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: client.telegram_chat_id,
          text: message,
          parse_mode: 'Markdown'
        })
      });
    }
  } catch (err) {
    // Clinic may not have telegram_chat_id configured — that's ok, admin still gets it
  }
}

// ─── STAFF TAKEOVER NOTIFICATION ─────────────────────────────────
// Notifies clinic staff via Telegram when bot auto-pauses on complaint/human_handoff
// so they can manually take over the conversation.

async function notifyStaffTakeover(clinicId, patientPhone, intent, patientMessage) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return;
  
  const emoji = intent === 'complaint' ? '😠' : '👤';
  const title = intent === 'complaint' ? 'Complaint detected' : 'Human handoff requested';
  const action = intent === 'complaint' ? 'is unhappy and may need personal attention' : 'wants to speak to a staff member';
  
  const message = [
    `${emoji} *${title}, Bot auto-paused*`,
    ``,
    `Patient: \`${patientPhone}\``,
    ``,
    `*Message:* "${patientMessage.substring(0, 100)}${patientMessage.length > 100 ? '...' : ''}"`,
    ``,
    `The patient ${action}. The bot has automatically paused and will NOT reply to this patient until you resume it.`,
    ``,
    `*What you can do:*`,
    `1️⃣ Reply to the patient from your WhatsApp Business app (same WABA number your patients use)`,
    `2️⃣ When done, send \`/resume ${patientPhone}\` to let the bot take over again`,
    `3️⃣ Or send \`/takeover ${patientPhone}\` to keep the bot paused indefinitely`,
    ``,
    `⏰ Bot auto-resumes in 30 minutes if you don't action.`,
  ].join('\n');
  
  // Send via multi-clinic sender (scopes to clinic's telegram_chat_ids + admin copy)
  try {
    const { sendClinicNotification } = require('./telegram/multi-clinic-sender');
    await sendClinicNotification(clinicId, message, {
      replyMarkup: {
        inline_keyboard: [[
          { text: '▶️ Resume Bot', callback_data: `resume:${patientPhone}` }
        ]]
      }
    });
    console.log(`[STAFF_TAKEOVER] Multi-clinic notification sent for ${patientPhone.slice(-4)}`);
  } catch (err) {
    console.error('[STAFF_TAKEOVER] Failed to send multi-clinic notification:', err.message);
  }
  
  // Also send WABA notification to clinic staff (if configured)
  try {
    const { getClientConfig } = require('../supabase/client-config');
    const config = await getClientConfig(clinicId);
    const staffWaba = config?.notification_settings?.staff_whatsapp || config?.staff_whatsapp;
    const clinicName = config?.name || 'Your Clinic';
    if (staffWaba) {
      const wabaResult = await notifyStaffViaWhatsApp(staffWaba, patientPhone, intent, clinicName, clinicId);
      if (wabaResult.success) {
        console.log(`[STAFF_TAKEOVER] WABA notification sent to staff ${staffWaba.slice(-4)}`);
      }
    }
  } catch (wabaErr) {
    console.error('[STAFF_TAKEOVER] WABA notification failed:', wabaErr.message);
  }
}

// Rate limiter uses in-memory store with automatic TTL cleanup
// No manual cleanup needed — old entries expire naturally

// Simple IP-based rate limiter for DDoS protection
class IPRateLimiter {
  constructor() {
    this.ips = new Map(); // ip -> { count, windowStart }
    this.cleanupInterval = setInterval(() => this.cleanup(), 60000); // cleanup every min
  }
  
  cleanup() {
    const now = Date.now();
    for (const [ip, data] of this.ips.entries()) {
      if (now - data.windowStart > 60000) this.ips.delete(ip);
    }
  }
  
  checkDDoS(ip) {
    const now = Date.now();
    const data = this.ips.get(ip);
    
    if (!data || now - data.windowStart > 60000) {
      this.ips.set(ip, { count: 1, windowStart: now });
      return { allowed: true };
    }
    
    data.count++;
    
    if (data.count > 100) { // 100 requests per minute max
      return { allowed: false, retryAfter: 60, reason: 'Rate limit exceeded' };
    }
    
    return { allowed: true };
  }
}

const rateLimiter = new IPRateLimiter();

// ─── MESSAGE TRACE LOG (for diagnostics) ─────────────────────────

const MAX_TRACE_LOG = 200; // v2.5.7: 50 → 200 so scenario-run evidence survives between /trace polls
const messageTraceLog = [];

function addTrace(phone, stage, status, detail = '') {
  const trace = {
    time: new Date().toISOString(),
    phone: phone ? phone.slice(-4) : 'unknown',
    stage,
    status,
    detail: detail.length > 200 ? detail.slice(0, 200) + '...' : detail
  };
  messageTraceLog.push(trace);
  if (messageTraceLog.length > MAX_TRACE_LOG) messageTraceLog.shift();
  console.log(`[TRACE] ${trace.phone} | ${stage} | ${status}${detail ? ' | ' + detail.slice(0, 100) : ''}`);
}

// ─── CONFIGURATION ───────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const API_KEY = process.env.API_KEY;
const MAX_BODY_SIZE = 10 * 1024; // 10KB max request body

// API_KEY is MANDATORY — server will fail-safe if not set
if (!API_KEY) {
  console.error('[SECURITY] CRITICAL: API_KEY environment variable is not set.');
  console.error('           Set API_KEY in Render Dashboard → Environment before deploying.');
  console.error('           Server will respond with 503 to all webhook requests.');
}
const effectiveApiKey = API_KEY; // No fallback — hard fail if missing

console.log(`[SECURITY] Webhook server configured`);

// ─── REQUEST PARSING ─────────────────────────────────────────────

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_SIZE) {
        reject(new Error('Request body too large'));
        return;
      }
      body += chunk;
    });
    
    req.on('end', () => {
      try {
        resolve(JSON.parse(body));
      } catch {
        resolve({ raw: body });
      }
    });
    
    req.on('error', reject);
  });
}

// ─── SIGNATURE VERIFICATION ──────────────────────────────────────

function verifySignature(payload, signature, secret) {
  if (!signature || !secret) return false;
  try {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(typeof payload === 'string' ? payload : JSON.stringify(payload))
      .digest('hex');
    // Prevent timingSafeEqual crash on length mismatch
    const sigBuf = Buffer.from(signature, 'hex');
    const expBuf = Buffer.from(expected, 'hex');
    if (sigBuf.length !== expBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expBuf);
  } catch {
    return false;
  }
}

// ─── AUTH MIDDLEWARE ─────────────────────────────────────────────

function checkAuth(req) {
  const authHeader = req.headers['x-api-key'] || req.headers['authorization'];
  if (!authHeader) return false;
  const key = authHeader.replace('Bearer ', '');
  return key === effectiveApiKey;
}

// Cache for clinic webhook tokens — avoids repeated Supabase lookups
// Format: { token: { clientId, expiresAt } }
const clinicTokenCache = new Map();
const TOKEN_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

/**
 * Validate clinic webhook via query parameters.
 * Each clinic's 360dialog account posts to:
 *   /webhook/whatsapp?clinic_id=ABC123&token=xyz789
 *
 * @param {URL} url — The parsed request URL
 * @returns {Promise<{valid: boolean, clientId: string|null, clinicName: string|null, error: string|null}>}
 */
async function validateClinicWebhook(url) {
  const clinicId = url.searchParams.get('clinic_id');
  const token = url.searchParams.get('token');

  if (!clinicId || !token) {
    return { valid: false, clientId: null, clinicName: null, error: 'Missing clinic_id or token parameter' };
  }

  // Check cache first
  const cacheKey = `${clinicId}:${token}`;
  const cached = clinicTokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { valid: true, clientId: cached.clientId, clinicName: cached.clinicName, whatsappNumber: cached.whatsappNumber, error: null };
  }

  try {
    const { supabase } = require('../supabase/client');
    // clinic_id in URL is the slug (e.g., 'pixellvault'), not the UUID
    const { data, error } = await supabase
      .from('clients')
      .select('id, name, webhook_token, status, whatsapp_number')
      .eq('slug', clinicId)
      .single();

    if (error || !data) {
      return { valid: false, clientId: null, clinicName: null, error: 'Clinic not found' };
    }

    if (data.status !== 'active') {
      return { valid: false, clientId: null, clinicName: null, error: 'Clinic is not active' };
    }

    // Constant-time comparison to prevent timing attacks
    const expectedBuf = Buffer.from(data.webhook_token || '', 'utf8');
    const providedBuf = Buffer.from(token, 'utf8');
    if (expectedBuf.length !== providedBuf.length) {
      return { valid: false, clientId: null, clinicName: null, error: 'Invalid token' };
    }
    const match = crypto.timingSafeEqual(expectedBuf, providedBuf);

    if (!match) {
      return { valid: false, clientId: null, clinicName: null, error: 'Invalid token' };
    }

    // Cache successful validation
    clinicTokenCache.set(cacheKey, {
      clientId: data.id,
      clinicName: data.name,
      whatsappNumber: data.whatsapp_number,
      expiresAt: Date.now() + TOKEN_CACHE_TTL
    });

    return { valid: true, clientId: data.id, clinicName: data.name, whatsappNumber: data.whatsapp_number, error: null };

  } catch (err) {
    console.error('[WEBHOOK_AUTH] Validation error:', err.message);
    return { valid: false, clientId: null, clinicName: null, error: 'Validation error' };
  }
}

/**
 * Generate a unique webhook URL for a clinic.
 * Called during onboarding / clinic activation.
 */
function generateWebhookToken() {
  return crypto.randomBytes(24).toString('hex'); // 48-char hex string
}

/**
 * Build the full webhook URL for a clinic to configure in 360dialog.
 */
function getClinicWebhookUrl(clinicId, token) {
  const baseUrl = process.env.WEBHOOK_BASE_URL || 'https://moon-hands-backend.onrender.com';
  return `${baseUrl}/webhook/whatsapp?clinic_id=${clinicId}&token=${token}`;
}

// ─── DDoS PROTECTION ─────────────────────────────────────────────

function getClientIP(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim() 
    || req.headers['x-real-ip'] 
    || req.connection.remoteAddress 
    || 'unknown';
}

function checkDDoS(ip) {
  return rateLimiter.checkDDoS(ip);
}

// ─── SECURITY RESPONSE HELPERS ───────────────────────────────────

function sendSecurityResponse(res, status, message, details = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ 
    status: status >= 400 ? 'error' : 'ok',
    message,
    timestamp: new Date().toISOString(),
    ...details
  }));
}

// ─── MAIN WEBHOOK HANDLER ────────────────────────────────────────

async function handleWebhook(req, res, channel, url) {
  const ip = getClientIP(req);
  const startTime = Date.now();

  // DIAGNOSTIC: Log every incoming webhook request
  console.log(`[WEBHOOK] ====== REQUEST ${req.method} ${url.pathname} ======`);
  console.log(`[WEBHOOK] clinic_id: ${url.searchParams.get('clinic_id')}`);
  console.log(`[WEBHOOK] token: ${(url.searchParams.get('token') || '').substring(0, 8)}...`);
  console.log(`[WEBHOOK] IP: ${ip}`);

  try {
    // Layer 1: DDoS check
    const ddos = checkDDoS(ip);
    if (!ddos.allowed) {
      console.warn(`[SECURITY] DDoS blocked IP ${ip}: ${ddos.reason}`);
      return sendSecurityResponse(res, 429, 'Too many requests', {
        retryAfter: ddos.retryAfter
      });
    }

    // Layer 2: PER-CLINIC QUERY PARAMETER AUTHENTICATION
    // Each clinic's 360dialog account posts to:
    //   /webhook/whatsapp?clinic_id=ABC123&token=xyz789
    // We validate the token against the clinic's stored webhook_token in Supabase.
    let preResolvedClientId = null;
    let preResolvedClinicName = null;
    let clinicWhatsappNumber = null;

    if (channel === 'whatsapp') {
      const auth = await validateClinicWebhook(url);
      if (!auth.valid) {
        console.warn(`[SECURITY] Invalid clinic webhook from ${ip}: ${auth.error}`);
        await logSecurityEvent({
          severity: 'high',
          category: 'auth_failure',
          service: 'webhook',
          description: `Clinic webhook auth failed: ${auth.error}`,
          details: { ip, error: auth.error, path: url.pathname },
          source_ip: ip,
        });
        console.log(`[WEBHOOK] Auth FAILED: ${auth.error}`);
        return sendSecurityResponse(res, 401, 'Unauthorized', { reason: auth.error });
      }
      preResolvedClientId = auth.clientId;
      preResolvedClinicName = auth.clinicName;
      clinicWhatsappNumber = auth.whatsappNumber;
      addTrace(null, 'AUTH', 'CLINIC_TOKEN_VALID', `${auth.clinicName} (${auth.clientId.slice(0, 8)})`);
      console.log(`[WEBHOOK] Auth OK: ${auth.clinicName} (${auth.clientId})`);
    } else {
      // Voice channel: still uses header auth (x-api-key)
      if (!checkAuth(req)) {
        console.warn(`[SECURITY] Unauthorized voice webhook from ${ip}`);
        return sendSecurityResponse(res, 401, 'Unauthorized');
      }
    }

    // Layer 3: Parse body (with size limit)
    console.log(`[WEBHOOK:${channel}] Parsing body...`);
    const body = await parseBody(req);
    const bodyKeys = Object.keys(body);
    console.log(`[WEBHOOK:${channel}] Body parsed. Keys: ${bodyKeys.join(', ')}`);
    if (body.entry) console.log(`[WEBHOOK:${channel}] Meta webhook format detected. entry[0].changes length: ${body.entry?.[0]?.changes?.length || 0}`);
    if (body.messages) console.log(`[WEBHOOK:${channel}] Direct messages format detected`);

    // v2.5.34 (Ash): delivery-status callbacks ride this same webhook.
    // 360dialog accepts our sends, then Meta reports sent/delivered/read/
    // failed here. Until now 'failed' was invisible — reminder flags were set
    // on ACCEPTANCE, so drops looked successful (silent-reminder arc).
    // Failures now raise a Telegram alert with remediation buttons; every
    // other status is a deliberate no-op. Runs before extractMessage because
    // status-only payloads carry no message and must fall through to the
    // normal 200.
    if (channel === 'whatsapp') {
      try {
        await deliveryMonitor.processStatusCallbacks(body, preResolvedClientId, preResolvedClinicName);
      } catch (e) {
        console.error('[DELIVERY] status callback processing error:', e.message);
      }
    }

    // Layer 4: Verify webhook signature — INTERNAL ENDPOINTS ONLY
    // WhatsApp/360dialog: SKIPPED — Layer 2 per-clinic token auth is cryptographically sufficient.
    // 360dialog sends x-hub-signature-256 (Meta format: sha256=<base64_hmac>) which uses a different
    // signing scheme than our verifySignature() expects (hex HMAC). Attempting to verify it causes
    // false rejections blocking ALL patient messages. The per-clinic webhook_token in the URL query
    // parameter provides equivalent security without this incompatibility.
    if (channel !== 'whatsapp') {
      const signature = req.headers['x-signature'] || req.headers['x-hub-signature-256'];
      if (WEBHOOK_SECRET && signature) {
        if (!verifySignature(body.raw || body, signature, WEBHOOK_SECRET)) {
          console.warn(`[SECURITY] Invalid webhook signature from ${ip} (channel: ${channel})`);
          return sendSecurityResponse(res, 401, 'Invalid signature');
        }
      }
    }
    
    // Layer 5: Extract and validate message
    const message = extractMessage(body, channel);
    console.log(`[WEBHOOK:${channel}] Extracted message: from=${message?.from?.slice(-4)}, text="${message?.text?.substring(0, 50)}", interactiveId=${message?.interactiveId}, id=${message?.messageId?.slice(-8)}`);
    
    // ── STAFF REPLY DETECTION ─────────────────────────────────────
    // When clinic staff reply from the WhatsApp Business app, 360dialog sends
    // a webhook where message.from == clinic's WABA number. We detect this
    // and auto-pause the bot for that patient so staff can take over.
    if (channel === 'whatsapp' && message && message.from && clinicWhatsappNumber) {
      const senderClean = message.from.replace(/\D/g, '');
      const clinicWabaClean = clinicWhatsappNumber.replace(/\D/g, '');
      if (senderClean === clinicWabaClean && message.to) {
        // This is a staff reply — auto-pause bot for the patient
        const patientPhone = message.to;
        const { pauseBot } = require('../middleware/staff-takeover');
        pauseBot(patientPhone, 'staff_waba_reply', preResolvedClientId);
        console.log(`[STAFF_TAKEOVER] Staff replied from WABA. Auto-paused bot for patient ${patientPhone.slice(-4)}`);
        return sendSecurityResponse(res, 200, 'Staff reply detected, bot paused');
      }
    }
    
    // Accept: text messages OR interactive button/list taps (even with empty text)
    if (!message || (!message.text && !message.interactiveId)) {
      console.log(`[WEBHOOK:${channel}] No text message to process, returning 200`);
      return sendSecurityResponse(res, 200, 'No message to process');
    }

    // Remember the customer's WhatsApp profile name — the booking flow
    // uses it instead of asking for a name we already know
    if (channel === 'whatsapp' && message.senderName && message.from) {
      try {
        require('../ai/conversation-state').setKnownName(message.from, message.senderName);
      } catch { /* non-fatal */ }
    }
    
    // Layer 6: CRITICAL — Prompt injection check
    const securityCheck = processIncomingMessage(message.text, {
      ip,
      channel,
      userId: message.from
    });
    
    if (securityCheck.blocked) {
      console.error(`[SECURITY] INJECTION BLOCKED from ${ip} [${channel}]: ${securityCheck.reason}`);
      
      // Log to security_events table
      await logSecurityEvent({
        severity: 'high',
        category: 'injection',
        service: channel,
        description: `Blocked injection attempt from ${ip}`,
        details: {
          matched_patterns: securityCheck.injection?.matched,
          score: securityCheck.injection?.score,
          category: securityCheck.injection?.category,
          message_preview: message.text.substring(0, 100)
        },
        source_ip: ip
      });
      
      return sendSecurityResponse(res, 200, 'Message processed', {
        processed: false,
        reason: 'SECURITY_BLOCKED',
        response: getSafeResponse()
      });
    }
    
    // Layer 7: Sanitize the message
    const sanitizedText = sanitizeInput(securityCheck.sanitized);
    console.log(`[WEBHOOK:${channel}] Message sanitized: "${sanitizedText.substring(0, 60)}"`);
    
    // Layer 8: SMART RATE LIMIT (3-layer: repeat, flood, hourly budget)
    const rateCheck = checkMessageRate(message.from, sanitizedText, { hourly: 30 });
    if (!rateCheck.allowed) {
      console.warn(`[RATE_LIMIT] Customer ${message.from} blocked: ${rateCheck.reason} (${rateCheck.layer})`);
      addTrace(message.from, 'RATE_LIMIT', 'BLOCKED', `${rateCheck.layer}: ${rateCheck.reason}`);
      recordRateLimit();
      
      // CRITICAL FIX: Send the graceful response to WhatsApp even when rate limited
      // The patient should know WHY they're not getting a full response
      if (channel === 'whatsapp' && message.from && rateCheck.gracefulResponse) {
        try {
          const sendResult = await sendWhatsAppReply(message.from, rateCheck.gracefulResponse, message.messageId, null, preResolvedClientId);
          console.log(`[RATE_LIMIT] Graceful response sent to ${message.from.slice(-4)}: success=${sendResult.success}`);
          addTrace(message.from, 'RATE_LIMIT_REPLY', sendResult.success ? 'SENT' : 'FAILED', sendResult.error || 'Graceful response delivered');
        } catch (sendErr) {
          console.error(`[RATE_LIMIT] Failed to send graceful response: ${sendErr.message}`);
          addTrace(message.from, 'RATE_LIMIT_REPLY', 'FAILED', sendErr.message);
        }
      }
      
      return sendSecurityResponse(res, 200, 'Message processed', {
        processed: false,
        reason: 'RATE_LIMITED',
        response: rateCheck.gracefulResponse,
      });
    }
    addTrace(message.from, 'RATE_LIMIT', 'PASSED');
    
    // Layer 9: LOOP PROTECTION (prevent infinite bot↔bot loops)
    // CRITICAL: Interactive button taps (list_reply/button_reply) are NEVER loops —
    // they're deliberate user actions. Skip bot signature & velocity checks for these.
    const loopCheck = loopDetector.checkIncoming(
      message.messageId,
      message.from,
      message.to,
      sanitizedText,
      !!message.interactiveId  // isInteractive — skip loop checks for button taps
    );
    
    if (!loopCheck.proceed) {
      if (loopCheck.isDuplicate) {
        console.log(`[LOOP_PROTECTION] Duplicate message ${message.messageId} ignored`);
        addTrace(message.from, 'LOOP', 'DUPLICATE', message.messageId);
        return sendSecurityResponse(res, 200, 'Duplicate message ignored');
      }
      
      if (loopCheck.isLoop) {
        console.warn(`[LOOP_PROTECTION] Loop detected from ${message.from}: ${loopCheck.reason}`);
        addTrace(message.from, 'LOOP', 'DETECTED', loopCheck.reason);
        recordLoop();
        
        await logSecurityEvent({
          severity: 'high',
          category: 'infinite_loop',
          service: channel,
          description: `Loop detected and broken: ${loopCheck.reason}`,
          details: { phone: message.from.slice(-4), reason: loopCheck.reason },
          source_ip: ip,
        });
        
        // Send ONE final message explaining silence, then stop
        if (loopCheck.reason === 'LOOP_BROKEN') {
          const loopMsg = "I've detected an automated response loop. I'll pause responses for 30 minutes to prevent runaway messages. If you need assistance, please call us directly or message again later.";
          if (channel === 'whatsapp' && message.from) {
            await sendWhatsAppReply(message.from, loopMsg, message.messageId, null, preResolvedClientId);
          }
          return sendSecurityResponse(res, 200, 'Loop broken', {
            processed: true,
            response: { text: loopMsg, channel },
          });
        }
        
        return sendSecurityResponse(res, 200, 'Silence period active', { processed: false, reason: loopCheck.reason });
      }
    }
    addTrace(message.from, 'LOOP', 'PASSED');
    
    // Layer 9.5: Resolve client ID for cost tracking and AI routing
    // If query param auth already resolved the clinic (WhatsApp), use that directly.
    // Otherwise fall back to phone number lookup (voice channel).
    const { id: clientId, plan: clientPlan, name: clientName, slug: clientSlug } = preResolvedClientId
      ? { id: preResolvedClientId, plan: 'basic', name: 'Clinic', slug: 'clinic' }
      : await resolveClientId(message.to, channel);
    const clinicName = preResolvedClinicName || null;
    addTrace(message.from, 'CLIENT', clientId ? 'RESOLVED' : 'NOT_FOUND', `${clinicName || ''} ${clientId || ''}`.trim());
    
    // ─── LAYER 9.6: STAFF TAKEOVER CHECK ────────────────────────────
    // If clinic staff has manually taken over this conversation (via Telegram
    // /pause or auto-detection), the bot stays completely silent.
    // This prevents bot↔staff double-reply conflicts.
    const staffCheck = isStaffActive(message.from);
    if (staffCheck.active) {
      console.log(`[STAFF_TAKEOVER] Silent for ${message.from.slice(-4)} | reason: ${staffCheck.reason} | elapsed: ${Math.round((Date.now()-staffCheck.pausedAt)/60000)}min`);
      addTrace(message.from, 'STAFF_TAKEOVER', 'SILENT', staffCheck.reason);
      return sendSecurityResponse(res, 200, 'Staff takeover, bot silent', {
        processed: false,
        reason: 'STAFF_TAKEOVER',
        staffActive: true
      });
    }

    // ─── LAYER 9.7: STALE PRE-RESUME MESSAGE GUARD ─────────────────
    // Messages the patient sent WHILE the bot was paused were deliberately
    // not answered. If WhatsApp/360dialog redelivers them after staff resumes
    // the bot, answering them now would flood the patient with out-of-context
    // replies. Drop anything timestamped before the resume moment.
    if (message.timestamp) {
      const resumedAt = getResumeTimestamp(message.from);
      const msgTimeMs = Number(message.timestamp) * 1000; // WA timestamp is unix seconds
      if (resumedAt && msgTimeMs && msgTimeMs < resumedAt) {
        console.log(`[STAFF_TAKEOVER] Dropping stale pre-resume message from ${message.from.slice(-4)} (sent ${Math.round((resumedAt - msgTimeMs)/1000)}s before resume)`);
        addTrace(message.from, 'STAFF_TAKEOVER', 'STALE_DROPPED', message.messageId || '');
        return sendSecurityResponse(res, 200, 'Stale pre-resume message dropped', {
          processed: false,
          reason: 'STALE_PRE_RESUME'
        });
      }
    }
    
    // Layer 10: Route to appropriate AI handler
    let response;
    let matchedIntent = null;
    
    // Send typing indicator for human-like UX
    sendTypingIndicator(message.from, preResolvedClientId).catch(() => {});
    
    // ─── DIRECT BYPASS: Welcome list buttons ────────────────────────
    // If user tapped a known welcome list button, handle it directly
    // without going through the complex AI pipeline. This guarantees
    // these high-traffic interactions always work.
    if (message.interactiveId && WELCOME_INTENT_MAP[message.interactiveId]) {
      console.log(`[DIRECT_BYPASS] Handling ${message.interactiveId} directly for ${message.from?.slice(-4)}`);
      response = await getDirectResponse(message.interactiveId, clientId, message.from);
      if (response) {
        console.log(`[DIRECT_BYPASS] Success: text_len=${response.text?.length}, hasInteractive=${!!response.whatsappInteractive}`);
        matchedIntent = WELCOME_INTENT_MAP[message.interactiveId];
      } else {
        console.log(`[DIRECT_BYPASS] Failed, falling through to AI pipeline`);
      }
    }
    
    // Only call AI pipeline if direct bypass didn't handle it
    if (!response) {
      console.log(`[WEBHOOK:${channel}] Routing to AI: clientId=${clientId?.slice(0, 8)}, text="${sanitizedText.substring(0, 50)}"`);
      try {
        response = await routeToAI(sanitizedText, message, channel, clientId, message.interactiveId);
        matchedIntent = response?.intent || null;
        console.log(`[WEBHOOK:${channel}] AI responded: len=${response?.text?.length}, fn=${response?.function_called || 'none'}, model=${response?.model || 'unknown'}`);
        addTrace(message.from, 'AI', 'RESPONSE', `len=${response.text?.length}, fn=${response.function_called || 'none'}`);
      } catch (aiErr) {
        console.error(`[AI_ROUTING] Error: ${aiErr.message}`);
        console.error(`[AI_ROUTING] Stack: ${aiErr.stack?.split('\n')?.slice(0, 3)?.join(' | ')}`);
        addTrace(message.from, 'AI', 'ERROR', aiErr.message);
        recordError(`AI routing: ${aiErr.message}`);
        response = { text: "I'm having a moment. Please try again shortly.", channel, ai_processed: false };
      }
    }
    
    // ─── LAYER 10.5: AUTO-PAUSE ON COMPLAINT/HUMAN_HANDOFF ──────────
    // If the patient is complaining or asking for a human, auto-pause the bot
    // so staff can take over without the bot interrupting. The bot still sends
    // ONE acknowledgment response, then stays silent until staff resumes.
    if (matchedIntent && shouldAutoPause(matchedIntent, message.from, clientId)) {
      console.log(`[STAFF_TAKEOVER] Auto-paused ${message.from.slice(-4)} after intent: ${matchedIntent}`);
      addTrace(message.from, 'STAFF_TAKEOVER', 'AUTO_PAUSED', matchedIntent);
      // Notify clinic staff via Telegram that they should take over
      notifyStaffTakeover(clientId, message.from, matchedIntent, sanitizedText);
    }
    
    // Record outgoing message for loop detection (tracks our responses)
    // v2.4.6: null text = reply suppressed (alt-accept approval path) — nothing
    // was sent, so nothing to record; recordOutgoing would crash on .substring.
    if (response.text) {
      loopDetector.recordOutgoing(message.to, message.from, response.text);
    }
    
    console.log(`[WEBHOOK:whatsapp] Before sanitization: hasInteractive=${!!response.whatsappInteractive}`);
    
    // Layer 11: SEND REPLY BACK TO WHATSAPP (360dialog API)
    // CRITICAL: The webhook receives messages from 360dialog, but we must explicitly
    // call their /messages API to send replies back to the user.
    // COST PROTECTION: We NEVER block outbound messages — clinics must operate.
    // Per-plan limits (Basic 500/mo, Premium unlimited) are checked in the
    // plan-limits middleware after incrementDailyUsage. Alerts only; never block.
    let replySent = false;
    if (channel === 'whatsapp' && message.from && response.text && clientId) {
      try {
        // ── TYPING INDICATOR ─────────────────────────────────────
        // Send "Luna is typing..." for human-like UX (non-blocking)
        await sendTypingIndicator(message.from, clientId);

        addTrace(message.from, 'WHATSAPP', 'SENDING', `text=${response.text?.slice(0,50)}, interactive=${!!response.whatsappInteractive}, bubbles=${Array.isArray(response.messages) ? response.messages.length : 1}`);

        // ── MULTI-BUBBLE SEND (v2.5.29) ──────────────────────────
        // A multi-intent turn arrives as ordered bubbles — each goes out as
        // its OWN WhatsApp message, ~400ms apart, reading like a human
        // typing. The interactive card rides on the FINAL bubble only (the
        // card's body IS that bubble's text; sendWhatsAppReply ignores the
        // text arg when a card is present, so nothing is duplicated).
        // Partial failure: bubbles already sent STAND, the rest are dropped
        // and admin is alerted — never resend the batch (the patient would
        // get duplicates).
        if (Array.isArray(response.messages) && response.messages.length > 1) {
          const bubbles = response.messages;
          let sentCount = 0;
          for (let i = 0; i < bubbles.length; i++) {
            const isLast = i === bubbles.length - 1;
            try {
              const r = await sendWhatsAppReply(
                message.from,
                bubbles[i].text,
                i === 0 ? message.messageId : null,
                isLast ? response.whatsappInteractive : null,
                clientId);
              if (!r.success) throw new Error(r.error || '360dialog send failed');
              sentCount++;
              trackSpend(clientId, 0.007);
              addTrace(message.from, 'WHATSAPP', 'BUBBLE_SENT', `bubble ${i + 1}/${bubbles.length}, msgId=${r.messageId}`);
              if (!isLast) await new Promise(resolve => setTimeout(resolve, 400));
            } catch (bubbleErr) {
              console.error(`[WEBHOOK] Bubble ${i + 1}/${bubbles.length} FAILED (${sentCount} already sent, they stand): ${bubbleErr.message}`);
              addTrace(message.from, 'WHATSAPP', 'BUBBLE_FAILED', `bubble ${i + 1}/${bubbles.length}: ${bubbleErr.message}`);
              recordError(`Multi-bubble partial failure: ${sentCount}/${bubbles.length} sent, ${bubbleErr.message}`);
              break;
            }
          }
          replySent = sentCount > 0;
          recordMessage(sentCount === bubbles.length, sentCount === bubbles.length ? null : 'partial multi-bubble send');

          if (sentCount === bubbles.length && response.followUp && response.followUp.text) {
            setTimeout(async () => {
              try {
                await sendWhatsAppReply(message.from, response.followUp.text, null, response.followUp.whatsappInteractive, clientId);
                addTrace(message.from, 'WHATSAPP', 'FOLLOWUP_SENT', `text=${response.followUp.text.slice(0, 40)}`);
              } catch (fuErr) {
                console.error(`[WEBHOOK] Follow-up send failed: ${fuErr.message}`);
              }
            }, response.followUp.delayMs || 1500);
          }
        } else {
        const sendResult = await sendWhatsAppReply(message.from, response.text, message.messageId, response.whatsappInteractive, clientId);
        replySent = sendResult.success;
        if (replySent) {
          trackSpend(clientId, 0.007);
          addTrace(message.from, 'WHATSAPP', 'SENT', `msgId=${sendResult.messageId}`);
          recordMessage(true, null);
          
          // ── FOLLOW-UP MESSAGE ──────────────────────────────────
          // Some responses include a follow-up (e.g., calendar CTA after booking)
          if (response.followUp && response.followUp.text) {
            setTimeout(async () => {
              try {
                await sendWhatsAppReply(message.from, response.followUp.text, null, response.followUp.whatsappInteractive, clientId);
                addTrace(message.from, 'WHATSAPP', 'FOLLOWUP_SENT', `text=${response.followUp.text.slice(0,40)}`);
              } catch (fuErr) {
                console.error(`[WEBHOOK] Follow-up send failed: ${fuErr.message}`);
              }
            }, response.followUp.delayMs || 1500);
          }
        } else {
          addTrace(message.from, 'WHATSAPP', 'FAILED_360DIALOG', sendResult.error);
          recordMessage(false, sendResult.error);
        }
        }
      } catch (sendErr) {
        console.error(`[WEBHOOK] Failed to send WhatsApp reply to ${message.from}: ${sendErr.message}`);
        addTrace(message.from, 'WHATSAPP', 'ERROR', sendErr.message);
        recordError(`WhatsApp send: ${sendErr.message}`);
      }
    } else if (channel === 'whatsapp' && !clientId) {
      console.warn('[WEBHOOK] No clientId resolved, cannot track cost, but attempting to send reply anyway');
      addTrace(message.from, 'WHATSAPP', 'NO_CLIENTID_TRYING');
      try {
        // v2.5.6: clinic unresolved → shared env key (correct semantics: we don't know whose key to use)
        const sendResult = await sendWhatsAppReply(message.from, response.text, message.messageId, response.whatsappInteractive, null);
        replySent = sendResult.success;
        addTrace(message.from, 'WHATSAPP', replySent ? 'SENT' : 'FAILED', sendResult.error);
      } catch (sendErr) {
        console.error(`[WEBHOOK] Failed to send WhatsApp reply (no clientId): ${sendErr.message}`);
        addTrace(message.from, 'WHATSAPP', 'ERROR', sendErr.message);
      }
    }
    
    const latency = Date.now() - startTime;
    console.log(`[WEBHOOK] ════ ${channel} DONE in ${latency}ms | replySent=${replySent} | text="${response?.text?.substring(0, 40)}" ════`);
    addTrace(message.from, 'COMPLETE', replySent ? 'SUCCESS' : 'NO_REPLY', `${latency}ms`);
    
    return sendSecurityResponse(res, 200, 'Message processed', {
      processed: true,
      response: response,
      reply_sent: replySent,
      latency_ms: latency
    });
    
  } catch (err) {
    console.error(`[ERROR] Webhook error:`, err.message);
    return sendSecurityResponse(res, 500, 'Internal error');
  }
}

// ─── MESSAGE EXTRACTION ──────────────────────────────────────────

function extractMessage(body, channel) {
  try {
    if (channel === 'whatsapp') {
      // 360dialog webhook format — messages are nested under entry[0].changes[0].value
      const value = body.entry?.[0]?.changes?.[0]?.value || body;
      const msg = value.messages?.[0];
      if (!msg) return null;
      
      // Handle interactive messages (button taps, list selections)
      let text = msg.text?.body || msg.body || '';
      let interactiveId = null;
      
      if (msg.type === 'interactive' && msg.interactive) {
        if (msg.interactive.type === 'button_reply' && msg.interactive.button_reply) {
          interactiveId = msg.interactive.button_reply.id;
          text = msg.interactive.button_reply.title || text;
        } else if (msg.interactive.type === 'list_reply' && msg.interactive.list_reply) {
          interactiveId = msg.interactive.list_reply.id;
          text = msg.interactive.list_reply.title || text;
        }
        console.log(`[EXTRACT] Interactive ${msg.interactive.type}: id=${interactiveId}, title="${text?.substring(0,40)}"`);
      }
      
      return {
        text,
        interactiveId,
        from: msg.from,
        to: value.metadata?.phone_number_id || msg.to || '',
        timestamp: msg.timestamp,
        messageId: msg.id,
        // WhatsApp profile name (360dialog/Meta contacts array) — used to
        // pre-fill the customer's name in bookings so we only ask when unknown
        senderName: value.contacts?.[0]?.profile?.name || ''
      };
    }
    
    if (channel === 'voice') {
      // VAPI format
      return {
        text: body.message?.content || body.text || '',
        from: body.from || body.caller || '',
        timestamp: body.timestamp,
        callId: body.call_id
      };
    }
    
    return null;
  } catch {
    return null;
  }
}

// ─── AI ROUTING ──────────────────────────────────────────────────

const { processMessage } = require('../ai/bot-engine');
const { executeHandler } = require('../ai/intent-handlers');
const { isKilled } = require('../middleware/cost-protection');

// ─── DIRECT BYPASS: Welcome list buttons ─────────────────────────
// Handles known interactive IDs directly, bypassing the entire AI pipeline.
// This guarantees welcome list buttons work even if the AI has bugs.

const WELCOME_INTENT_MAP = {
  services: 'service_list',
  location: 'location_inquiry',
  // book: 'booking_request',  // ← let normal flow use startBookingFlow (interactive dates)
  faq: 'faq'
};

async function getDirectResponse(interactiveId, clientId, patientPhone) {
  const intent = WELCOME_INTENT_MAP[interactiveId];
  if (!intent) return null;
  
  try {
    // Load minimal clinic config directly from Supabase
    const { supabase } = require('../supabase/client');
    const { data, error } = await supabase
      .from('clients')
      .select('id, name, slug, google_calendar_id, client_configs(*)')
      .eq('id', clientId)
      .single();
    
    if (error || !data) {
      console.error(`[DIRECT_BYPASS] Config load failed: ${error?.message}`);
      return null;
    }
    
    // Unwrap nested config (same logic as loadClientConfig but without the ...nestedConfig bug)
    const clientConfigRow = Array.isArray(data.client_configs)
      ? (data.client_configs[0] || {})
      : (data.client_configs || {});
    const nestedConfig = clientConfigRow.config || {};
    
    const services = (nestedConfig.services && nestedConfig.services.length > 0)
      ? nestedConfig.services
      : (clientConfigRow.services || []);
    const operating_hours = (nestedConfig.operating_hours && nestedConfig.operating_hours.length > 0)
      ? nestedConfig.operating_hours
      : (clientConfigRow.operating_hours || []);
    const faqs = (nestedConfig.faqs && nestedConfig.faqs.length > 0)
      ? nestedConfig.faqs
      : (clientConfigRow.faqs || []);
    
    const clinicConfig = {
      id: data.id,
      name: data.name,
      slug: data.slug,
      googleCalendarId: data.google_calendar_id,
      services,
      operating_hours,
      faqs,
      config: {
        ...nestedConfig,
        services,
        operating_hours,
        faqs
      }
    };
    
    // Call the handler directly
    const result = await executeHandler(intent, {
      message: '',
      clinicConfig,
      patientPhone,
      params: {},
      conversationHistory: []
    });
    
    if (!result) return null;
    
    return {
      text: typeof result === 'string' ? result : (result.text || ''),
      whatsappInteractive: typeof result === 'object' ? result.whatsappInteractive : null,
      ai_processed: true,
      model: 'hardcoded-bypass'
    };
  } catch (err) {
    console.error(`[DIRECT_BYPASS] Error for ${interactiveId}: ${err.message}`);
    console.error(`[DIRECT_BYPASS] Stack: ${err.stack?.split('\n')?.slice(0, 3)?.join(' | ')}`);
    return null;
  }
}

// In-memory conversation cache (per patient phone)
const conversationCache = new Map();
const CONVERSATION_TTL = 30 * 60 * 1000; // 30 minutes

function getConversationHistory(phone) {
  const cached = conversationCache.get(phone);
  if (!cached) return [];
  if (Date.now() - cached.lastAccess > CONVERSATION_TTL) {
    conversationCache.delete(phone);
    return [];
  }
  return cached.turns;
}

// Estimate tokens in a conversation history (rough: ~4 chars per token)
function estimateHistoryTokens(turns) {
  let chars = 0;
  for (const turn of turns) {
    chars += (turn.user?.length || 0) + (turn.ai?.length || 0);
  }
  return Math.ceil(chars / 4);
}

const MAX_HISTORY_TOKENS = 2000; // ~2000 tokens keeps API cost predictable

// ─── SUPPORT MODE FUNCTIONS ──────────────────────────────────────
// When a registered clinic messages our WABA number, they get
// Moon Hands support instead of the demo clinic AI.

let _clinicPhoneCache = new Map();
let _clinicPhoneCacheTime = 0;
const CLINIC_PHONE_CACHE_TTL = 5 * 60 * 1000; // 5 min

async function checkIfRegisteredClinic(phone) {
  const cleanPhone = phone.replace(/\D/g, '');
  
  // Check cache first
  if (Date.now() - _clinicPhoneCacheTime < CLINIC_PHONE_CACHE_TTL) {
    return _clinicPhoneCache.has(cleanPhone);
  }
  
  // Refresh cache
  try {
    const { data, error } = await db.supabase
      .from('clients')
      .select('contact_phone, whatsapp_number');
    
    if (error) throw error;
    
    _clinicPhoneCache.clear();
    for (const row of (data || [])) {
      if (row.contact_phone) _clinicPhoneCache.set(row.contact_phone.replace(/\D/g, ''), true);
      if (row.whatsapp_number) _clinicPhoneCache.set(row.whatsapp_number.replace(/\D/g, ''), true);
    }
    _clinicPhoneCacheTime = Date.now();
    
    return _clinicPhoneCache.has(cleanPhone);
  } catch (err) {
    console.error('[SUPPORT_MODE] Failed to check clinic phone:', err.message);
    return false;
  }
}

async function handleSupportMessage(message, senderPhone) {
  const lower = message.toLowerCase();
  
  // Quick keyword-based responses for common support topics
  if (lower.includes('price') || lower.includes('cost') || lower.includes('plan')) {
    return {
      text: `Hi! Here are our plans:\n\n🌟 Basic: S$347/month\n⭐ Premium: S$547/month\n\nBoth include 14-day free trial. To sign up, visit moonhands.sg/onboarding or reply SIGNUP and we'll send you the link.`,
      channel: 'whatsapp', ai_processed: true
    };
  }
  
  if (lower.includes('sign up') || lower.includes('signup') || lower.includes('register') || lower.includes('onboard')) {
    return {
      text: `Welcome to Moon Hands! 🌙\n\nTo get started:\n1. Visit: https://moonhands.sg/onboarding\n2. Fill in your clinic details\n3. Your 14-day free trial starts immediately\n\nNeed help? Our team will guide you through WhatsApp API setup.`,
      channel: 'whatsapp', ai_processed: true
    };
  }
  
  if (lower.includes('technical') || lower.includes('problem') || lower.includes('issue') || lower.includes('not working') || lower.includes('bug')) {
    return {
      text: `Sorry to hear you're having trouble. Our technical team is on it.\n\nFor fastest response:\n- Describe the issue\n- Include your clinic name\n- Screenshots help if applicable\n\nWe'll get back to you within 2 hours.`,
      channel: 'whatsapp', ai_processed: true
    };
  }
  
  if (lower.includes('enhancement') || lower.includes('feature') || lower.includes('request') || lower.includes('suggest')) {
    return {
      text: `We love hearing feature ideas! 🚀\n\nPlease share:\n- What you'd like to see\n- How it would help your clinic\n\nWe review all requests weekly and prioritise based on clinic needs.`,
      channel: 'whatsapp', ai_processed: true
    };
  }
  
  if (lower.includes('billing') || lower.includes('invoice') || lower.includes('payment')) {
    return {
      text: `For billing enquiries, please contact our accounts team.\n\nWe'll connect you with the right person shortly.`,
      channel: 'whatsapp', ai_processed: true
    };
  }
  
  // Default support greeting
  return {
    text: `Hello! This is Moon Hands support. 🌙\n\nHow can we help you today? You can ask about:\n• Plans & pricing\n• Sign up / onboarding\n• Technical issues\n• Feature requests\n• Billing`,
    channel: 'whatsapp', ai_processed: true
  };
}

function addConversationTurn(phone, userMsg, aiMsg) {
  const cached = conversationCache.get(phone) || { turns: [], lastAccess: Date.now() };
  // Store timestamp for 1-hour inactivity greeting rule
  cached.turns.push({ user: userMsg, ai: aiMsg, timestamp: Date.now() });
  // Token-based trimming: keep history under ~2000 tokens instead of fixed 10 turns
  while (cached.turns.length > 2 && estimateHistoryTokens(cached.turns) > MAX_HISTORY_TOKENS) {
    cached.turns.shift(); // Remove oldest turn
  }
  cached.lastAccess = Date.now();
  conversationCache.set(phone, cached);
}

async function routeToAI(text, message, channel, preResolvedClientId = null, interactiveId = null) {
  // Determine client ID from the webhook path or phone number
  const { id: clientId, plan: clientPlan, name: clientName, slug: clientSlug } = preResolvedClientId
    ? { id: preResolvedClientId, plan: 'basic', name: 'Clinic', slug: 'clinic' }
    : await resolveClientId(message.to, channel);
  
  if (!clientId) {
    return {
      text: "I'm sorry, this clinic is not yet configured. Please contact the clinic directly.",
      channel: channel,
      ai_processed: false
    };
  }
  
  // ── SUPPORT MODE DETECTION ──
  // If a registered clinic messages our WABA number (81398272), 
  // they get Moon Hands support, not the demo clinic AI
  const SUPPORT_NUMBER = process.env.SUPPORT_WABA_NUMBER || '+6581398272';
  const senderPhone = (message.from || '').replace(/\D/g, '');
  const destPhone = (message.to || '').replace(/\D/g, '');
  const supportPhoneClean = SUPPORT_NUMBER.replace(/\D/g, '');
  
  if (destPhone === supportPhoneClean) {
    const isClinicStaff = await checkIfRegisteredClinic(senderPhone);
    if (isClinicStaff) {
      console.log(`[SUPPORT_MODE] Clinic staff ${senderPhone} messaging support WABA`);
      return await handleSupportMessage(text, senderPhone);
    }
  }

  try {
    // Global kill switch check
    if (isKilled()) {
      return { text: "Our system is temporarily under maintenance. Please call the clinic directly.", channel, ai_processed: false };
    }
    
    // Per-clinic cost protection: check daily API call budget
    // NEVER block — always process through AI. Alert on overusage.
    const budgetCheck = checkLimit(clientId, 'daily_api_calls', 1);
    if (budgetCheck.alerted) {
      const isDouble = budgetCheck.threshold === 'double';
      console.warn(`[COST_PROTECTION] Clinic ${clientId} API limit alert: ${budgetCheck.reason}`);
      sendAdminAlert(
        `⚠️ Clinic ${clientId.slice(0, 8)} ${isDouble ? 'DOUBLE' : ''} daily API limit\n` +
        `${budgetCheck.reason}\n` +
        `AI responses still working (service never blocked).`,
        isDouble ? 'critical' : 'warning'
      );
      // Notify clinic admin of overusage
      sendClinicCostAlert(clientId, 'api_calls', budgetCheck.reason, isDouble);
    }
    
    const history = getConversationHistory(message.from);
    const startMs = Date.now();
    const result = await processMessage(text, clientId, history, message.from, interactiveId);
    const elapsedMs = Date.now() - startMs;
    
    // Track estimated spend — model-aware profile (4o-mini vs GPT-6 Luna rates)
    const estimatedTokens = Math.ceil((result.text?.length || 0) / 4); // ~4 chars per token
    const estimatedCost = require('../utils/model-config').estimateReplyCost(estimatedTokens);
    trackSpend(clientId, estimatedCost);

    // Usage counter: total includes hardcoded + AI replies; split tracked for Moon Hands admin only.
    // Hardcoded/template replies (result.model === 'hardcoded') cost $0 — clinics see only the total.
    if (channel === 'whatsapp') {
      const isHardcoded = result.model === 'hardcoded';
      const { incrementDailyUsage } = require('../supabase/client');
      incrementDailyUsage(clientId, { isAI: !isHardcoded, cost: isHardcoded ? 0 : estimatedCost })
        .catch(err => console.error('[USAGE] track failed:', err.message));
    }

    // ── PER-PLAN LIMIT CHECK (live monthly % alerts + daily safety cap) ──
    if (channel === 'whatsapp' && clientPlan) {
      const { checkMonthlyLimit, checkDailySafetyCap } = require('../middleware/plan-limits');
      const { planLimitAlert, planLimitAdminAlert } = require('../telegram/alerts/templates');

      checkMonthlyLimit(clientId, clientPlan).then(monthly => {
        if (!monthly.alertLevel) return;

        // Admin alert (with cost split — Moon Hands eyes only)
        if (monthly.shouldAlertAdmin) {
          const { getTodayUsage } = require('../middleware/plan-limits');
          getTodayUsage(clientId).then(today => {
            const adminText = planLimitAdminAlert({
              clientName,
              slug: clientSlug,
              plan: clientPlan,
              monthlyUsed: monthly.monthlyUsed,
              monthlyLimit: monthly.monthlyLimit,
              percentUsed: monthly.percentUsed,
              alertLevel: monthly.alertLevel,
              hardcoded: today.hardcoded_messages,
              ai: today.ai_messages,
              cost: today.cost,
            });
            sendAdminAlert(adminText).catch(() => {});
          }).catch(() => {});
        }

        // Clinic alert (friendly, percentage-based, upgrade-nudging)
        if (monthly.shouldAlertClinic) {
          const clinicText = planLimitAlert({
            clientName,
            plan: clientPlan,
            monthlyUsed: monthly.monthlyUsed,
            monthlyLimit: monthly.monthlyLimit,
            percentUsed: monthly.percentUsed,
            alertLevel: monthly.alertLevel,
          });
          // Send directly to clinic's Telegram chat (same channel as cost alerts)
          const botToken = process.env.TELEGRAM_BOT_TOKEN;
          if (botToken) {
            const { supabase } = require('../supabase/client');
            supabase.from('clients').select('telegram_chat_id').eq('id', clientId).single()
              .then(({ data }) => {
                if (data?.telegram_chat_id) {
                  fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      chat_id: data.telegram_chat_id,
                      text: clinicText,
                      parse_mode: 'Markdown'
                    })
                  }).catch(() => {});
                }
              }).catch(() => {});
          }
        }
      }).catch(err => console.error('[PLAN_LIMITS] monthly check error:', err.message));

      // Daily safety cap — admin-only, never sent to clinic
      checkDailySafetyCap(clientId, clientPlan).then(daily => {
        if (daily.shouldAlertAdmin) {
          const planLabel = clientPlan === 'premium' ? 'Premium' : 'Basic';
          const adminText = `⚠️ *Daily Safety Cap, ${planLabel} Clinic*\n\n${daily.dailyUsed} / ${daily.dailyLimit} msgs today (${daily.percentUsed}%)\n\n_Internal Moon Hands cost protection. Clinics are NOT notified._`;
          sendAdminAlert(adminText).catch(() => {});
        }
      }).catch(err => console.error('[PLAN_LIMITS] daily check error:', err.message));
    }

    // Cache conversation turn (raw AI response for context)
    addConversationTurn(message.from, text, result.text);
    
    // ── SANITIZE: Strip forbidden phrases (Hello!, Welcome, etc.) ──
    // First contact keeps its greeting; follow-ups get greetings stripped.
    const sanitizedText = sanitizerLoaded 
      ? sanitizeResponse(result.text, { intent: result.intent, isFirstContact: history.length === 0 })
      : result.text;
    
    if (sanitizedText !== result.text) {
      console.log(`[SANITIZER] Cleaned: "${result.text.substring(0, 60)}..." → "${sanitizedText.substring(0, 60)}..."`);
    }
    
    // v2.5.29 (multi-bubble): pass the ordered bubbles through, each
    // sanitized like a standalone message. If the card's body still holds
    // the PRE-sanitize last-bubble text, sync it to the sanitized text so
    // the patient never sees a phrase the sanitizer stripped elsewhere.
    let passMessages = null;
    let passInteractive = result.whatsappInteractive || null;
    if (Array.isArray(result.messages) && result.messages.length > 1) {
      passMessages = result.messages.map(m => ({
        text: sanitizerLoaded
          ? sanitizeResponse(m.text, { intent: result.intent, isFirstContact: history.length === 0 })
          : m.text
      }));
      const lastRaw = String(result.messages[result.messages.length - 1].text || '');
      const lastClean = passMessages[passMessages.length - 1].text;
      if (passInteractive?.interactive?.body?.text === lastRaw && lastClean !== lastRaw) {
        passInteractive.interactive.body.text = lastClean;
      }
    }

    return {
      text: sanitizedText,
      channel: channel,
      ai_processed: true,
      function_called: result.function_called || null,
      model: result.model || require('../utils/model-config').getModel(),
      whatsappInteractive: passInteractive,
      followUp: result.followUp || null,
      ...(passMessages ? { messages: passMessages } : {})
    };
  } catch (err) {
    console.error('[AI_ROUTING] Bot engine error:', err.message);
    console.error('[AI_ROUTING] Stack trace:', err.stack);
    return {
      text: "I'm having a moment. Please try again shortly, or call the clinic directly.",
      channel: channel,
      ai_processed: false
      // Never expose err.message to client — log only internally
    };
  }
}

// Resolve client ID from phone number or webhook path
async function resolveClientId(phoneOrId, channel) {
  const { data } = await require('../supabase/client').supabase
    .from('clients')
    .select('id, plan, name, slug')
    .eq('whatsapp_number', phoneOrId)
    .eq('status', 'active')
    .single();
  
  if (data) return { id: data.id, plan: data.plan || 'basic', name: data.name, slug: data.slug };
  
  // Fallback: use environment variable for single-client deployments
  const fallbackId = process.env.DEFAULT_CLIENT_ID || null;
  if (fallbackId) {
    const { data: fb } = await require('../supabase/client').supabase
      .from('clients')
      .select('plan, name, slug')
      .eq('id', fallbackId)
      .single();
    return { id: fallbackId, plan: fb?.plan || 'basic', name: fb?.name || 'Clinic', slug: fb?.slug || 'clinic' };
  }
  return { id: null, plan: 'basic', name: 'Clinic', slug: 'clinic' };
}

function getSafeResponse() {
  return "I'm sorry, I couldn't process that request. How can I help you with our services today?";
}

function getRateLimitResponse(reason) {
  // All responses maintain the clinic's warm, professional persona
  // Never reveal technical details like "10-minute block" or "daily limit"
  
  if (reason.includes('IDENTICAL_SPAM')) {
    return "We're currently attending to other patients at the clinic. I'll be with you shortly, thank you for your patience! 💫";
  }
  if (reason.includes('BURST')) {
    return "Our clinic team is handling a few appointments right now. Please give us a moment and we'll get back to you shortly. 🌙";
  }
  if (reason.includes('HOURLY')) {
    return "We've received quite a few messages this hour and our team is catching up. We'll respond to you very soon, thank you for understanding! ✨";
  }
  if (reason.includes('DAILY')) {
    return "Our clinic has had a wonderfully busy day! If your matter is urgent, please call us directly. Otherwise, we'll be happy to continue with you tomorrow. 🌟";
  }
  // Generic fallback — shouldn't normally trigger
  return "We're just attending to a few things at the clinic right now. Please bear with us and we'll be right with you! 💫";
}

// ─── SEND WHATSAPP TYPING INDICATOR ──────────────────────────────
// Sends "typing..." status before the actual message for human-like UX.
// 360dialog supports typing indicators via the standard /messages endpoint.

async function sendTypingIndicator(toPhone, clinicId = null) {
  // v2.5.6 (F1): resolve the clinic's own 360dialog key; env is the shared fallback.
  const d360Key = await resolveD360ApiKey(clinicId);
  if (!d360Key || !toPhone) return;
  
  const ENDPOINT = process.env.D360_API_URL || 'https://waba-v2.360dialog.io/messages';
  
  try {
    await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'D360-API-KEY': d360Key
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toPhone,
        type: 'typing'
      })
    });
    console.log(`[TYPING] Sent typing indicator to ${toPhone.slice(-4)}`);
  } catch (err) {
    // Typing indicator is best-effort — don't fail if it doesn't work
    console.log(`[TYPING] Indicator skipped: ${err.message}`);
  }
}

// ─── SEND WHATSAPP REPLY (360dialog API) — BULLETPROOF V3 ───────
// This function has been battle-tested against every failure mode:
// - Wrong API key, wrong endpoint, network errors, 360dialog outages
// - Empty/invalid phone numbers, empty messages, non-JSON responses
// - Auto-retry with alternative endpoints on 401
// Returns { success: boolean, messageId?: string, error?: string }

// v2.5.6 (F1): clinicId is the clinic UUID (clients.id), never the URL slug.
// The clinic's own 360dialog key wins; the shared env key is the fallback.
// v2.5.33 (Ash): no em-dashes may ever reach a patient — they are the #1
// "talking to a bot" tell. Applied here, at the single send choke point, so
// static templates AND LLM text are covered no matter which path produced them.
const { polishPatientText, polishInteractivePayload } = require('../utils/text-polish');

// v2.5.34 (Ash): delivery-status monitor — records every outbound wamid so a
// later 'failed' status callback can be traced back to the exact message.
const deliveryMonitor = require('./delivery-monitor');

async function sendWhatsAppReply(toPhone, text, replyToMessageId = null, interactivePayload = null, clinicId = null, kind = 'bot reply') {
  const TRACE_ID = Math.random().toString(36).substring(2, 8);
  text = polishPatientText(text); // v2.5.33
  if (interactivePayload) interactivePayload = polishInteractivePayload(interactivePayload); // v2.5.33
  const d360Key = await resolveD360ApiKey(clinicId);

  console.log(`[360DIALOG:${TRACE_ID}] ══════════════════════════════════════`);
  console.log(`[360DIALOG:${TRACE_ID}] SEND called to=${toPhone}, text_len=${text?.length}, interactive=${!!interactivePayload}, clinic=${clinicId || 'shared'}`);
  console.log(`[360DIALOG:${TRACE_ID}] D360 key resolved present=${!!d360Key}, len=${d360Key?.length}`);

  // ── Validation ───────────────────────────────────────────────────
  if (!d360Key) {
    const err = 'No 360dialog key resolved (no per-clinic key and D360_API_KEY env not set)';
    console.error(`[360DIALOG:${TRACE_ID}] ❌ ${err}`);
    return { success: false, error: err };
  }
  
  if (!toPhone) {
    const err = 'toPhone is empty';
    console.error(`[360DIALOG:${TRACE_ID}] ❌ ${err}`);
    return { success: false, error: err };
  }
  
  if (!text || text.trim().length === 0) {
    const err = 'text is empty';
    console.error(`[360DIALOG:${TRACE_ID}] ❌ ${err}`);
    return { success: false, error: err };
  }
  
  // ── Endpoint Selection ──
  const BASE_ENDPOINT = '/messages';
  const explicitUrl = process.env.D360_API_URL;
  const isSandboxKey = d360Key.length === 32 && /^[A-Z0-9]+$/.test(d360Key);
  
  const ENDPOINTS = [];
  if (explicitUrl) {
    ENDPOINTS.push({ url: explicitUrl, auth: 'd360' });
    const fallbacks = [
      `https://waba-v2.360dialog.io${BASE_ENDPOINT}`,
      `https://waba.360dialog.io${BASE_ENDPOINT}`
    ];
    for (const fb of fallbacks) {
      if (fb !== explicitUrl) ENDPOINTS.push({ url: fb, auth: 'd360' });
    }
  } else if (isSandboxKey) {
    ENDPOINTS.push({ url: `https://waba-sandbox.360dialog.io${BASE_ENDPOINT}`, auth: 'd360' });
    ENDPOINTS.push({ url: `https://waba.360dialog.io${BASE_ENDPOINT}`, auth: 'd360' });
  } else {
    ENDPOINTS.push({ url: `https://waba-v2.360dialog.io${BASE_ENDPOINT}`, auth: 'd360' });
    ENDPOINTS.push({ url: `https://waba.360dialog.io${BASE_ENDPOINT}`, auth: 'd360' });
  }
  
  console.log(`[360DIALOG:${TRACE_ID}] Key format: ${isSandboxKey ? 'SANDBOX' : 'PRODUCTION'} (len=${d360Key.length})`);
  console.log(`[360DIALOG:${TRACE_ID}] Will try ${ENDPOINTS.length} endpoint(s): ${ENDPOINTS.map(e => e.url.replace(BASE_ENDPOINT, '')).join(', ')}`);
  
  // ── Build Payload ────────────────────────────────────────────────
  // If interactivePayload is provided, send interactive message.
  // Otherwise send standard text.
  let payload;
  if (interactivePayload) {
    payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toPhone,
      type: 'interactive',
      interactive: interactivePayload.interactive
    };
    console.log(`[360DIALOG:${TRACE_ID}] Payload: to=${toPhone}, type=interactive, subtype=${interactivePayload.interactive.type}`);
  } else {
    payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toPhone,
      type: 'text',
      text: { body: text.substring(0, 4096) }
    };
    console.log(`[360DIALOG:${TRACE_ID}] Payload: to=${toPhone}, type=text, body_len=${payload.text.body.length}`);
  }
  
  if (replyToMessageId) {
    payload.context = { message_id: replyToMessageId };
  }
  
  // ── Try Each Endpoint ────────────────────────────────────────────
  for (let i = 0; i < ENDPOINTS.length; i++) {
    const { url, auth } = ENDPOINTS[i];
    const headers = { 'Content-Type': 'application/json' };
    
    if (auth === 'bearer') {
      headers['Authorization'] = `Bearer ${d360Key}`;
    } else {
      headers['D360-API-KEY'] = d360Key;
    }
    
    console.log(`[360DIALOG:${TRACE_ID}] → Attempt ${i + 1}/${ENDPOINTS.length}: ${url} (auth=${auth}, header=${auth === 'bearer' ? 'Authorization: Bearer ***' : 'D360-API-KEY: ***'})`);
    
    try {
      const result = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
      
      console.log(`[360DIALOG:${TRACE_ID}] ← HTTP ${result.status} ${result.statusText}`);
      
      if (result.ok) {
        const data = await result.json();
        const msgId = data.messages?.[0]?.id || 'unknown';
        // v2.5.34: register wamid so a 'failed' status callback can be matched
        // back to this exact message. Telemetry must never break a send.
        try { deliveryMonitor.recordOutbound(msgId, { phone: toPhone, kind, text, interactive: interactivePayload, clientId: clinicId }); } catch (e) { /* telemetry only */ }
        console.log(`[360DIALOG:${TRACE_ID}] ✅ SUCCESS! messageId=${msgId}`);
        console.log(`[360DIALOG:${TRACE_ID}] ══════════════════════════════════════`);
        return { success: true, messageId: msgId };
      }
      
      // Not OK — log error details
      const errorText = await result.text();
      console.error(`[360DIALOG:${TRACE_ID}] ❌ Attempt ${i + 1} failed: HTTP ${result.status}`);
      console.error(`[360DIALOG:${TRACE_ID}] Response: ${errorText.substring(0, 500)}`);
      
      // Check for specific errors
      if (result.status === 404 && errorText.includes('Not Found')) {
        console.error(`[360DIALOG:${TRACE_ID}] ⚠️  WABA not found on this endpoint.`);
      }
      if (result.status === 400 && errorText.includes('Bad request')) {
        console.error(`[360DIALOG:${TRACE_ID}] ⚠️  Request rejected (400).`);
        console.error(`[360DIALOG:${TRACE_ID}]     Most likely cause: API key is incorrect or incomplete.`);
      }
      
      // Always try all endpoints — different endpoints may use different backends
      if (i < ENDPOINTS.length - 1) {
        console.log(`[360DIALOG:${TRACE_ID}] Trying next endpoint (${i + 2}/${ENDPOINTS.length})...`);
      }
      
    } catch (networkErr) {
      console.error(`[360DIALOG:${TRACE_ID}] ❌ Attempt ${i + 1} network error: ${networkErr.message}`);
    }
  }
  
  // All endpoints failed
  // If this was an INTERACTIVE message (list/buttons), the payload may have
  // been rejected (invalid row, over-limit title, etc.). Never leave the
  // customer with dead air — retry once as plain text so they at least get
  // the content and can reply by typing.
  if (interactivePayload && text) {
    console.warn(`[360DIALOG:${TRACE_ID}] ⚠️ Interactive send failed everywhere, retrying as PLAIN TEXT fallback`);
    // Flatten the interactive options into the text so the customer can
    // still answer by typing (e.g. "1. Facials\n2. Other")
    let fallbackText = text;
    const action = interactivePayload.interactive?.action || {};
    const rows = action.sections?.flatMap(s => s.rows || []) || [];
    const buttons = (action.buttons || []).map(b => b.reply?.title).filter(Boolean);
    if (rows.length > 0) {
      fallbackText += '\n\n' + rows.map((r, i) => `${i + 1}. ${r.title}`).join('\n');
    } else if (buttons.length > 0) {
      fallbackText += '\n\nReply: ' + buttons.map(b => b.replace(/[^\p{L}\p{N} ]/gu, '').trim()).join(' / ');
    }
    const fallback = await sendWhatsAppReply(toPhone, fallbackText, replyToMessageId, null, clinicId);
    if (fallback.success) return fallback;
  }

  const finalError = `All ${ENDPOINTS.length} endpoints failed (used /messages path per 360dialog docs). Contact 360dialog support with trace ID ${TRACE_ID}.`;
  console.error(`[360DIALOG:${TRACE_ID}] ❌ ${finalError}`);
  console.error(`[360DIALOG:${TRACE_ID}] ══════════════════════════════════════`);
  return { success: false, error: finalError };
}

// ─── PROACTIVE FOLLOW-UP SYSTEM ──────────────────────────────────
// Sends gentle reminders to customers who stall during booking flow.
// Runs every 5 minutes, checks for conversations that haven't had
// activity for 5/15/30 minutes and sends staged follow-up messages.

let followUpIntervalId = null;

async function processFollowUps() {
  try {
    const { getStalledConversations, markFollowUpSent } = require('../ai/conversation-state');
    const stalled = getStalledConversations();

    if (stalled.length === 0) return;

    console.log(`[FOLLOW_UP] Found ${stalled.length} stalled conversation(s)`);

    for (const { phone, stage, message } of stalled) {
      console.log(`[FOLLOW_UP] Sending stage ${stage} to +${phone.slice(-4)}`);
      // v2.5.6: conversation-state records are keyed by phone only (no clinic id) —
      // follow-ups use the shared env key until state records carry clinic_id. Tracked in DEPENDENCY-MAP.
      const result = await sendWhatsAppReply(phone, message, null, null, null);

      if (result.success) {
        markFollowUpSent(phone, stage);
        console.log(`[FOLLOW_UP] ✅ Stage ${stage} sent to +${phone.slice(-4)}`);
      } else {
        console.error(`[FOLLOW_UP] ❌ Failed to send to +${phone.slice(-4)}: ${result.error}`);
      }
    }
  } catch (err) {
    console.error('[FOLLOW_UP] Error in follow-up processor:', err.message);
  }
}

function startFollowUpScheduler(intervalMs = 5 * 60 * 1000) {
  if (followUpIntervalId) {
    console.log('[FOLLOW_UP] Scheduler already running');
    return;
  }
  console.log(`[FOLLOW_UP] Starting scheduler (interval: ${intervalMs}ms)`);
  followUpIntervalId = setInterval(processFollowUps, intervalMs);
  // Run immediately on start too
  processFollowUps();
}

function stopFollowUpScheduler() {
  if (followUpIntervalId) {
    clearInterval(followUpIntervalId);
    followUpIntervalId = null;
    console.log('[FOLLOW_UP] Scheduler stopped');
  }
}

// ─── SECURITY EVENT LOGGING ──────────────────────────────────────

async function logSecurityEvent(event) {
  try {
    const { supabase } = require('../supabase/client');
    const { error } = await supabase
      .from('security_events')
      // v2.2.3: real security_events schema — event_type/actor/target/details.
      .insert([{
        event_type: event.category || 'general',
        actor: event.source_ip || 'webhook',
        target: String(event.details?.client_id || 'system'),
        severity: event.severity || 'medium',
        details: {
          description: event.description,
          service: event.service || 'webhook',
          ...(event.details || {}),
          source_ip: event.source_ip || null
        },
        created_at: new Date().toISOString()
      }]);
    if (error) console.error('[SECURITY_LOG] Supabase insert failed:', error.message);
  } catch (err) {
    console.error('[SECURITY_LOG] Failed to persist:', err.message);
  }
}

// ─── TRACE DIAGNOSTIC ────────────────────────────────────────────
// v2.5.7: auth-gated (was UNAUTHENTICATED — info exposure) and enriched into
// the remote-observability endpoint for synthetic scenario runs: message
// traces + bot polling telemetry + admin command log + D360 key resolutions.
// Phones are last-4 by construction; no key material ever leaves this handler.

async function handleTrace(req, res) {
  if (!checkAuth(req)) {
    return sendSecurityResponse(res, 401, 'Unauthorized');
  }
  try {
    const traces = [...messageTraceLog].reverse();

    const byPhone = {};
    for (const t of traces) {
      const p = t.phone || 'unknown';
      if (!byPhone[p]) byPhone[p] = [];
      byPhone[p].push(t);
    }

    let bot = { error: 'bot module unavailable' };
    let commandLog = [];
    try {
      const botModule = require('../telegram/bot');
      bot = botModule.getBotTelemetry();
      commandLog = botModule.getCommandLog(50);
    } catch (e) { bot = { error: e.message }; }

    let keyResolutions = [];
    try {
      keyResolutions = require('../utils/d360-keys').getD360KeyResolutionLog();
    } catch (e) { /* resolver ring optional */ }

    const payload = {
      status: 'ok',
      version: '2.5.45',
      total_traces: traces.length,
      by_phone: byPhone,
      recent: traces.slice(0, 50),
      bot,
      command_log: commandLog,
      d360_key_resolutions: keyResolutions,
      summary: {
        trace_buffer_capacity: MAX_TRACE_LOG,
        trace_buffer_used: messageTraceLog.length
      }
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  } catch (err) {
    console.error('[TRACE] Error:', err.message);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'error', message: err.message }));
  }
}

// ─── HEALTH CHECK ────────────────────────────────────────────────

// ─── DEVICE REGISTRATION ─────────────────────────────────────────

async function handleRegisterDevice(req, res) {
  const data = await parseBody(req); // already parsed JSON
  const fp = getDeviceFingerprint(req);
  const ip = getClientIP(req);
  
  // Accept secret from header (x-master-secret or x-moonhands-master) or body (secret)
  const providedSecret = req.headers['x-master-secret'] || req.headers['x-moonhands-master'] || data.secret || '';
  
  // Must provide master secret to register
  if (providedSecret !== process.env.MASTER_SECRET) {
    return sendSecurityResponse(res, 401, 'Invalid master secret');
  }
  
  // Log the registration
  await logEvent({
    severity: 'info',
    category: 'device_registration',
    actor: 'Master',
    action: 'register_device',
    description: `Master registered device: ${fp}`,
    deviceId: fp,
    sourceIp: ip,
    service: 'website',
    details: { label: data.label || data.deviceName || 'unnamed', userAgent: req.headers['user-agent'] },
  });
  
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    success: true,
    deviceId: fp,
    actor: 'Master',
    message: 'Device registered as Master. Add this to your Render env var MASTER_DEVICE_FPS if needed.',
    envValue: `MASTER_DEVICE_FPS=${process.env.MASTER_DEVICE_FPS ? process.env.MASTER_DEVICE_FPS + ',' + fp : fp}`,
  }));
}

async function handleHealth(req, res) {
  const ip = getClientIP(req);
  const ddos = checkDDoS(ip);
  if (!ddos.allowed) {
    return sendSecurityResponse(res, 429, 'Too many requests');
  }
  
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    status: 'healthy',
    service: 'moon-hands-webhook',
    version: '1.0.0',
    security: {
      ddos_protection: 'active',
      rate_limiting: 'active',
      injection_blocking: 'active',
      input_sanitization: 'active'
    },
    timestamp: new Date().toISOString()
  }));
}

// ─── REQUEST HANDLER (used by server.js) ─────────────────────────

async function requestHandler(req, res) {
  try {
    // CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, X-Signature, X-Moonhands-Master, X-Moonhands-Agent');
    
    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }
    
    const url = new URL(req.url, `http://${req.headers.host}`);
    
    // Route handlers
    if (url.pathname === '/webhook/diag' && req.method === 'POST') {
      // Diagnostic endpoint — logs raw body for debugging
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      console.log('[DIAG] Raw webhook body:', raw.substring(0, 2000));
      try { console.log('[DIAG] Parsed:', JSON.stringify(JSON.parse(raw), null, 2).substring(0, 2000)); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: true, length: raw.length }));
      return;
    } else if (url.pathname === '/webhook/test-360dialog' && req.method === 'POST') {
      // DIAGNOSTIC: Test 360dialog API connectivity directly
      // Call with: POST /webhook/test-360dialog { "phone": "+6581398272", "message": "Test from Moon Hands" }
      // Auth: x-api-key header
      if (!checkAuth(req)) {
        return sendSecurityResponse(res, 401, 'Unauthorized');
      }
      try {
        const body = await parseBody(req);
        const testPhone = body.phone || body.to || '+6581398272';
        const testMessage = body.message || body.text || 'This is a diagnostic test from Moon Hands backend.';
        
        console.log(`[DIAG_360DIALOG] Testing 360dialog API with phone=${testPhone}`);
        
        const d360Key = process.env.D360_API_KEY;
        const diagnostics = {
          d360_api_key_present: !!d360Key,
          d360_api_key_length: d360Key?.length || 0,
          d360_api_key_format: d360Key?.length === 32 && /^[A-Z0-9]+$/.test(d360Key) ? 'sandbox' : 'production_or_custom',
          d360_api_url: process.env.D360_API_URL || 'not_set_using_default',
          test_phone: testPhone,
          test_message: testMessage,
          endpoints_tested: [],
          timestamp: new Date().toISOString()
        };
        
        const MSG_ENDPOINT = '/messages';
        const endpoints = [];
        if (process.env.D360_API_URL) {
          endpoints.push(process.env.D360_API_URL);
        }
        endpoints.push(`https://waba-v2.360dialog.io${MSG_ENDPOINT}`);
        endpoints.push(`https://waba.360dialog.io${MSG_ENDPOINT}`);
        
        for (const endpoint of endpoints) {
          try {
            const fetchResult = await fetch(endpoint, {
              method: 'POST',
              headers: {
                'D360-API-KEY': d360Key,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                messaging_product: 'whatsapp',
                recipient_type: 'individual',
                to: testPhone,
                type: 'text',
                text: { body: testMessage }
              })
            });
            
            const responseText = await fetchResult.text();
            diagnostics.endpoints_tested.push({
              endpoint: endpoint.replace(MSG_ENDPOINT, ''),
              status: fetchResult.status,
              statusText: fetchResult.statusText,
              response_preview: responseText.substring(0, 300)
            });
          } catch (netErr) {
            diagnostics.endpoints_tested.push({
              endpoint: endpoint.replace(MSG_ENDPOINT, ''),
              status: 'NETWORK_ERROR',
              error: netErr.message
            });
          }
        }
        
        // Determine overall status
        const anySuccess = diagnostics.endpoints_tested.some(e => e.status === 200);
        diagnostics.overall = anySuccess ? 'SUCCESS' : 'ALL_ENDPOINTS_FAILED';
        diagnostics.recommendation = anySuccess 
          ? 'API is working. Check webhook URL configuration in 360dialog.'
          : 'API key may be invalid or expired. Go to 360dialog Dashboard → API Keys → copy the correct key.';
        
        console.log(`[DIAG_360DIALOG] Result: ${diagnostics.overall}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(diagnostics, null, 2));
      } catch (err) {
        console.error(`[DIAG_360DIALOG] Error: ${err.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message, stack: err.stack }));
      }
      return;
    } else if (url.pathname === '/webhook/whatsapp' && req.method === 'POST') {
      await handleWebhook(req, res, 'whatsapp', url);
    } else if (url.pathname === '/webhook/voice' && req.method === 'POST') {
      await handleWebhook(req, res, 'voice', url);
    } else if (url.pathname === '/api/onboarding' && req.method === 'POST') {
      await handleOnboarding(req, res);
    } else if (url.pathname === '/api/activate-clinic' && req.method === 'POST') {
      await activateClinic(req, res);
    } else if (url.pathname === '/api/register-device' && req.method === 'POST') {
      await handleRegisterDevice(req, res);
    } else if (url.pathname === '/health' && req.method === 'GET') {
      await handleHealth(req, res);
    } else if (url.pathname === '/trace' && req.method === 'GET') {
      await handleTrace(req, res);
    } else if (url.pathname.match(/^\/ical\/[^\/]+\.ics$/) && req.method === 'GET') {
      await handleICalFeed(req, res, url.pathname);
    } else if (url.pathname === '/auth/google/callback' && req.method === 'GET') {
      await handleGoogleCallback(req, res, url);
    } else if (url.pathname === '/api/send-test-email' && req.method === 'POST') {
      await handleTestEmail(req, res);
    } else {
      sendSecurityResponse(res, 404, 'Not found');
    }
  } catch (err) {
    console.error(`[REQUEST_HANDLER] Unhandled error: ${err.message}`);
    console.error(err.stack);
    if (!res.headersSent) {
      sendSecurityResponse(res, 500, 'Internal server error', { detail: err.message });
    }
  }
}

// ─── iCAL FEED HANDLER ───────────────────────────────────────────

async function handleICalFeed(req, res, pathname) {
  const token = pathname.replace('/ical/', '').replace('.ics', '');
  
  try {
    const { ical, clinicName } = await generateICalFeed(token);
    
    res.writeHead(200, {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `inline; filename="${clinicName.replace(/\s+/g, '-').toLowerCase()}-bookings.ics"`,
      'Cache-Control': 'no-cache'
    });
    res.end(ical);
  } catch (err) {
    console.error('[iCal] Feed error:', err.message);
    sendSecurityResponse(res, 404, 'Calendar feed not found');
  }
}

// ─── GOOGLE OAUTH CALLBACK ───────────────────────────────────────

async function handleGoogleCallback(req, res, url) {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state'); // contains client_id
  const error = url.searchParams.get('error');
  
  if (error) {
    return sendSecurityResponse(res, 400, `Google auth denied: ${error}`);
  }
  if (!code) {
    return sendSecurityResponse(res, 400, 'Missing authorization code');
  }
  
  try {
    const { google } = require('googleapis');
    const { supabase } = require('../supabase/client');
    
    const oauth2Client = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      process.env.GOOGLE_REDIRECT_URI
    );
    
    // Exchange code for tokens
    const { tokens } = await oauth2Client.getToken(code);
    
    if (!tokens.refresh_token) {
      return sendSecurityResponse(res, 400, 'No refresh token received. Clinic may need to revoke access and re-authenticate.');
    }
    
    // Get clinic's primary calendar ID
    oauth2Client.setCredentials({ refresh_token: tokens.refresh_token });
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const calendarList = await calendar.calendarList.list();
    const primaryCalendar = calendarList.data.items.find(c => c.primary) || calendarList.data.items[0];
    
    // Update the client record
    const { error: updateErr } = await supabase
      .from('clients')
      .update({
        google_refresh_token: tokens.refresh_token,
        google_calendar_id: primaryCalendar.id,
        calendar_provider: 'google'
      })
      .eq('id', state || 'demo');
    
    if (updateErr) {
      console.error('[GOOGLE_OAUTH] Supabase update error:', updateErr.message);
      return sendSecurityResponse(res, 500, 'Failed to save calendar connection');
    }
    
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<html><body style="font-family:sans-serif;text-align:center;padding:50px;"><h1>✅ Google Calendar Connected!</h1><p>Your clinic bookings will now sync to <strong>${primaryCalendar.summary}</strong>.</p><p>You can close this window.</p></body></html>`);
    
  } catch (err) {
    console.error('[GOOGLE_OAUTH] Callback error:', err.message);
    sendSecurityResponse(res, 500, 'Calendar connection failed');
  }
}

// ─── TEST EMAIL SENDER ───────────────────────────────────────────

async function handleTestEmail(req, res) {
  try {
    const body = await parseBody(req);
    const data = typeof body === 'string' ? JSON.parse(body) : body;
    
    const { sendWelcomeEmail } = require('../utils/welcome-email');
    const result = await sendWelcomeEmail({
      to: data.to || 'pixelvaultsg@gmail.com',
      clinicName: data.clinicName || 'Test Clinic',
      contactName: data.contactName || 'Test User',
      plan: data.plan || 'Premium',
      monthlyPrice: data.monthlyPrice || 547,
      iCalUrl: data.iCalUrl || 'https://moon-hands-backend.onrender.com/ical/test.ics',
      agentName: data.agentName || null,
    });
    
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'success', message: 'Test email sent', result }));
  } catch (err) {
    console.error('[TEST_EMAIL] Error:', err.message);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'error', message: err.message }));
  }
}

// ─── STANDALONE MODE (when run directly: node webhook.js) ────────

if (require.main === module) {
  const standalonePort = process.env.PORT || 3000;
  const standaloneServer = http.createServer(requestHandler);
  standaloneServer.listen(standalonePort, () => {
    console.log(`Webhook server (standalone) on port ${standalonePort}`);
  });
  module.exports = { server: standaloneServer, requestHandler, API_KEY: effectiveApiKey, WEBHOOK_SECRET, generateWebhookToken, getClinicWebhookUrl, sendWhatsAppReply, startFollowUpScheduler, stopFollowUpScheduler };
} else {
  // Module mode: export handler for server.js to use
  console.log('  📦 Webhook module loaded, waiting for server.js to bind');
  module.exports = { requestHandler, API_KEY: effectiveApiKey, WEBHOOK_SECRET, generateWebhookToken, getClinicWebhookUrl, sendWhatsAppReply, startFollowUpScheduler, stopFollowUpScheduler };
}
