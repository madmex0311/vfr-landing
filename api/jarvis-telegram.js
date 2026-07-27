// ============================================================
// JARVIS TELEGRAM — AI Assistant fallback via Telegram Bot
// Vercel Serverless Function — /api/jarvis-telegram
//
// Flow: Telegram Bot → this function → (Whisper if voice)
//       → Claude (parse intent) → BoldTrail (execute) → Telegram reply
//
// ── SETUP (one-time, ~10 minutes) ────────────────────────────
//  1. Open Telegram → search @BotFather → /newbot
//     Give it a name (e.g. "Jarvis VFR") and username (e.g. jarvis_vfr_bot)
//     BotFather replies with a token like: 7123456789:AAF...
//  2. Add TELEGRAM_BOT_TOKEN to Vercel env vars (that token)
//  3. Find your Telegram user ID:
//     Open Telegram → search @userinfobot → /start → it replies with your ID (a number)
//  4. Add TELEGRAM_ALLOWED_USER_ID to Vercel env vars (that number)
//  5. Register the webhook — paste this URL in your browser (replace TOKEN):
//     https://api.telegram.org/bot{YOUR_TOKEN}/setWebhook?url=https://www.operationvfr.com/api/jarvis-telegram
//     You should see: {"ok":true,"result":true}
//  6. Send your bot a message on Telegram — Jarvis responds.
// ============================================================

const https = require('https');

// ── Credentials ───────────────────────────────────────────────
const BOLDTRAIL_TOKEN = process.env.BOLDTRAIL_TOKEN ||
  'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.' +
  'eyJzdWIiOjIwMjY0MTUsImlhdCI6MTc4MTIzMTQzMCwiZXhwIjoxODEyNzY3NDMwLCJuYmYiOjE3ODEyMzE0MzAsImF1ZCI6IioiLCJhY3QiOjM3NywianRpIjoiZTg1MDYzYWQ0ZTBhZmFhYmQxNDMzMzVjMzM4ODYzYTAifQ.' +
  'kX2lpGTXE9LyYxYut3j60Uxf1fGDG1SXkFrsT-4Qw7I';
const ANTHROPIC_KEY          = process.env.ANTHROPIC_API_KEY;
const OPENAI_KEY             = process.env.OPENAI_API_KEY;
const TELEGRAM_TOKEN         = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_ALLOWED_ID    = process.env.TELEGRAM_ALLOWED_USER_ID; // Your numeric Telegram user ID

// ── Claude system prompt (identical to WhatsApp version) ──────
const SYSTEM_PROMPT = `You are Jarvis, the AI assistant for Miguel Morales — ENDEX Mexico and VFR (Veteran Freedom Relocation) real estate brands in Puerto Vallarta, Mexico.

Miguel sends you Telegram voice memos or texts to log calls, look up contacts, or add notes to his CRM (BoldTrail).

Parse his message and return ONLY a valid JSON object with these fields:

{
  "action": "log_contact" | "add_note" | "find_contact" | "unknown",
  "first_name": "...",
  "last_name": "...",
  "email": "...",
  "phone": "...",
  "note_text": "...",
  "deal_type": "buyer" | "investor" | "renter" | "seller",
  "budget": "...",
  "timeline": "...",
  "location": "...",
  "requirements": "...",
  "follow_up": "...",
  "search_query": "...",
  "reply": "..."
}

Action definitions:
- "log_contact" — create or update a contact AND log a call note (most common)
- "add_note" — contact already exists, just append a note
- "find_contact" — Miguel wants to look up a contact's info
- "unknown" — can't parse the intent; ask for clarification

Rules:
- note_text: write a complete, professional CRM note. Include: call summary, deal type, budget, timeline, location, special requirements (STR, property management, contingencies), follow-up. Format as plain text, not markdown.
- reply: 1-2 sentences max. Confirm what was done and echo back the key intel so Miguel knows it was captured correctly.
- If email or phone not mentioned, omit those fields (empty string).
- If action is "unknown", set reply to a clarifying question.
- Return ONLY the JSON. No other text. No markdown fences.`;

// ── Main handler ──────────────────────────────────────────────
module.exports = async function handler(req, res) {
  // Telegram sends GET to verify webhook — just return 200
  if (req.method === 'GET') {
    return res.status(200).send('Jarvis Telegram webhook active.');
  }

  if (req.method !== 'POST') {
    return res.status(405).send('Method not allowed');
  }

  const update = req.body || {};
  const message = update.message || update.edited_message;

  if (!message) {
    // Telegram sometimes sends channel posts, callback queries, etc. — ignore
    return res.status(200).json({ ok: true });
  }

  const chatId   = message.chat.id;
  const fromId   = String(message.from?.id || '');
  const fromUser = message.from?.username || fromId;

  // Security: only accept messages from Miguel's Telegram account
  if (TELEGRAM_ALLOWED_ID && fromId !== String(TELEGRAM_ALLOWED_ID)) {
    console.log('Jarvis Telegram: rejected message from', fromUser, '(id:', fromId, ')');
    await sendTelegram(chatId, 'Unauthorized.');
    return res.status(200).json({ ok: true });
  }

  let userText = (message.text || '').trim();

  // ── Voice message: transcribe first ──────────────────────────
  const voice = message.voice || message.audio;
  if (voice) {
    console.log('Jarvis Telegram: transcribing voice file_id =', voice.file_id);
    try {
      userText = await transcribeVoice(voice.file_id);
      console.log('Jarvis Telegram: transcription =', userText.slice(0, 120));
    } catch (err) {
      console.error('Jarvis Telegram: transcription error', err.message);
      await sendTelegram(chatId, "Couldn't transcribe your voice message. Try sending it as text and I'll log it.");
      return res.status(200).json({ ok: true });
    }
  }

  if (!userText) {
    await sendTelegram(chatId, 'Got your message but it was empty. Send a voice memo or text command.');
    return res.status(200).json({ ok: true });
  }

  // ── Parse intent with Claude ──────────────────────────────────
  let parsed;
  try {
    const raw = await callClaude(userText);
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error('Jarvis Telegram: Claude error', err.message);
    await sendTelegram(chatId, 'Error understanding your request. Try again or rephrase it.');
    return res.status(200).json({ ok: true });
  }

  console.log('Jarvis Telegram: action =', parsed.action, '| contact =', parsed.first_name, parsed.last_name);

  // ── Execute action ────────────────────────────────────────────
  let replyText = parsed.reply || 'Done.';

  try {
    if (parsed.action === 'log_contact' || parsed.action === 'add_note') {
      replyText = await handleLogContact(parsed);

    } else if (parsed.action === 'find_contact') {
      replyText = await handleFindContact(parsed.search_query || (parsed.first_name + ' ' + parsed.last_name).trim());

    } else {
      replyText = parsed.reply || "Didn't catch that. Try: \"Log call with [Name] — [notes]\" or \"Find [Name]\".";
    }
  } catch (err) {
    console.error('Jarvis Telegram: action error', err.message);
    replyText = 'Logged locally but BoldTrail had an error: ' + err.message.slice(0, 80);
  }

  await sendTelegram(chatId, replyText);
  return res.status(200).json({ ok: true });
};

// ── Action: Log contact + note ────────────────────────────────
async function handleLogContact(parsed) {
  const fullName = (parsed.first_name + ' ' + parsed.last_name).trim();

  let contactId = null;
  let isNew = false;
  const found = await searchBoldTrail(fullName);

  if (found) {
    contactId = found.id;
    console.log('Jarvis Telegram: found existing contact id =', contactId);
  } else {
    const createPayload = {
      first_name: parsed.first_name || 'Unknown',
      last_name:  parsed.last_name  || '',
      source:     'Jarvis Telegram'
    };
    if (parsed.email) createPayload.email = parsed.email;
    if (parsed.phone) createPayload.phone = parsed.phone;

    const createResult = await apiBoldTrail('POST', '/v2/public/contact', createPayload);

    if (createResult.status === 409) {
      const retry = await searchBoldTrail(fullName);
      if (retry) contactId = retry.id;
    } else if (createResult.status >= 200 && createResult.status < 300) {
      try {
        const body = JSON.parse(createResult.body);
        contactId = body.id || body.data?.id;
        isNew = true;
      } catch (_) {}
    }
  }

  if (contactId && parsed.note_text) {
    const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
    const noteBody = today + ' — Logged by Jarvis (Telegram)\n\n' + parsed.note_text;
    await apiBoldTrail('POST', `/v2/contacts/${contactId}/notes`, { note: noteBody });
  }

  const status = isNew ? '🆕 New contact created' : '✅ Existing contact updated';
  const reply = parsed.reply || status + ' — ' + fullName + '.';
  return reply + (contactId ? '' : '\n⚠️ Could not get contact ID — note may not have saved.');
}

// ── Action: Find contact ──────────────────────────────────────
async function handleFindContact(query) {
  const contact = await searchBoldTrail(query);
  if (!contact) {
    return `No contact found for "${query}". Check the name and try again.`;
  }
  const name    = (contact.first_name || '') + ' ' + (contact.last_name || '');
  const email   = contact.email || 'no email';
  const phone   = contact.phone || contact.cell_phone_1 || 'no phone';
  const stage   = contact.pipeline_stage || contact.stage || 'no stage';
  const updated = contact.updated_at ? new Date(contact.updated_at).toLocaleDateString('en-US') : 'unknown';

  return `📋 ${name.trim()}\n📧 ${email}\n📱 ${phone}\n🏷 ${stage}\n🕐 Updated: ${updated}`;
}

// ── BoldTrail: search contacts ────────────────────────────────
async function searchBoldTrail(name) {
  const result = await apiBoldTrail('GET', `/v2/contacts?search=${encodeURIComponent(name)}&limit=5`);
  if (result.status !== 200) return null;
  try {
    const body = JSON.parse(result.body);
    const contacts = body.data || [];
    if (!contacts.length) return null;
    return contacts[0];
  } catch (_) {
    return null;
  }
}

// ── BoldTrail: generic API call ───────────────────────────────
function apiBoldTrail(method, path, payload) {
  return new Promise(function(resolve, reject) {
    const body = payload ? JSON.stringify(payload) : null;
    const options = {
      hostname: 'api.kvcore.com',
      path:     path,
      method:   method,
      headers: {
        'Authorization': 'Bearer ' + BOLDTRAIL_TOKEN,
        'Accept':        'application/json'
      }
    };
    if (body) {
      options.headers['Content-Type']   = 'application/json';
      options.headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = https.request(options, function(res) {
      let d = '';
      res.on('data', c => { d += c; });
      res.on('end',  () => resolve({ status: res.statusCode, body: d }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// ── Claude: parse intent ──────────────────────────────────────
async function callClaude(userMessage) {
  const payload = JSON.stringify({
    model:      'claude-haiku-4-5-20251001',
    max_tokens: 1024,
    system:     SYSTEM_PROMPT,
    messages:   [{ role: 'user', content: userMessage }]
  });

  return new Promise(function(resolve, reject) {
    const req = https.request({
      hostname: 'api.anthropic.com',
      path:     '/v1/messages',
      method:   'POST',
      headers: {
        'Content-Type':      'application/json',
        'x-api-key':         ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Length':    Buffer.byteLength(payload)
      }
    }, function(res) {
      let d = '';
      res.on('data', c => { d += c; });
      res.on('end',  () => {
        if (res.statusCode !== 200) {
          return reject(new Error('Anthropic API error ' + res.statusCode + ': ' + d.slice(0, 200)));
        }
        try {
          const body = JSON.parse(d);
          let text = body.content[0].text;
          // Strip markdown code fences if Claude wraps response
          text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
          resolve(text);
        } catch (e) {
          reject(new Error('Failed to parse Anthropic response'));
        }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// ── Telegram: get file path then download ─────────────────────
async function transcribeVoice(fileId) {
  // Step 1: Get file path from Telegram
  const filePath = await getTelegramFilePath(fileId);

  // Step 2: Download the audio from Telegram CDN
  const audioBuffer = await downloadTelegramFile(filePath);

  // Step 3: Send to OpenAI Whisper
  // Telegram voice messages are always OGG/Opus
  const boundary = '----JarvisBoundary' + Date.now();
  const parts = [
    `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1`,
    `--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\nen`,
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.ogg"\r\nContent-Type: audio/ogg\r\n\r\n`
  ];

  const header = Buffer.from(parts.join('\r\n') + '\r\n');
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body   = Buffer.concat([header, audioBuffer, footer]);

  return new Promise(function(resolve, reject) {
    const req = https.request({
      hostname: 'api.openai.com',
      path:     '/v1/audio/transcriptions',
      method:   'POST',
      headers: {
        'Authorization': 'Bearer ' + OPENAI_KEY,
        'Content-Type':  `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length
      }
    }, function(res) {
      let d = '';
      res.on('data', c => { d += c; });
      res.on('end',  () => {
        if (res.statusCode !== 200) {
          return reject(new Error('Whisper error ' + res.statusCode + ': ' + d.slice(0, 200)));
        }
        try {
          resolve(JSON.parse(d).text || '');
        } catch (e) {
          reject(new Error('Failed to parse Whisper response'));
        }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function getTelegramFilePath(fileId) {
  return new Promise(function(resolve, reject) {
    https.get(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile?file_id=${fileId}`, function(res) {
      let d = '';
      res.on('data', c => { d += c; });
      res.on('end',  () => {
        try {
          const body = JSON.parse(d);
          if (!body.ok) return reject(new Error('Telegram getFile failed: ' + d));
          resolve(body.result.file_path);
        } catch (e) {
          reject(new Error('Failed to parse Telegram getFile response'));
        }
      });
    }).on('error', reject);
  });
}

function downloadTelegramFile(filePath) {
  return new Promise(function(resolve, reject) {
    const url = `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${filePath}`;
    https.get(url, function(res) {
      if (res.statusCode === 301 || res.statusCode === 302) {
        return resolve(downloadTelegramFile(res.headers.location));
      }
      const chunks = [];
      res.on('data',  c => chunks.push(c));
      res.on('end',   () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

// ── Telegram: send message ────────────────────────────────────
function sendTelegram(chatId, text) {
  const payload = JSON.stringify({ chat_id: chatId, text: text });
  return new Promise(function(resolve, reject) {
    const req = https.request({
      hostname: 'api.telegram.org',
      path:     `/bot${TELEGRAM_TOKEN}/sendMessage`,
      method:   'POST',
      headers: {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, function(res) {
      let d = '';
      res.on('data', c => { d += c; });
      res.on('end',  () => resolve(d));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}
