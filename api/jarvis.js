// ============================================================
// JARVIS — WhatsApp AI Assistant for ENDEX Mexico / VFR
// Vercel Serverless Function — /api/jarvis
//
// Flow: Twilio WhatsApp → this function → (Whisper if voice)
//       → Claude (parse intent) → BoldTrail (execute) → WhatsApp reply
// ============================================================

const https = require('https');

// ── Credentials (set these in Vercel environment variables) ──
const BOLDTRAIL_TOKEN = process.env.BOLDTRAIL_TOKEN ||
  'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.' +
  'eyJzdWIiOjIwMjY0MTUsImlhdCI6MTc4MTIzMTQzMCwiZXhwIjoxODEyNzY3NDMwLCJuYmYiOjE3ODEyMzE0MzAsImF1ZCI6IioiLCJhY3QiOjM3NywianRpIjoiZTg1MDYzYWQ0ZTBhZmFhYmQxNDMzMzVjMzM4ODYzYTAifQ.' +
  'kX2lpGTXE9LyYxYut3j60Uxf1fGDG1SXkFrsT-4Qw7I';
const ANTHROPIC_KEY   = process.env.ANTHROPIC_API_KEY;
const OPENAI_KEY      = process.env.OPENAI_API_KEY;
const TWILIO_SID      = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH     = process.env.TWILIO_AUTH_TOKEN;

// Only messages from this number are accepted (Miguel's US WhatsApp)
const ALLOWED_FROM = process.env.JARVIS_ALLOWED_FROM || 'whatsapp:+19032150203';

// ── Claude system prompt ──────────────────────────────────────
const SYSTEM_PROMPT = `You are Jarvis, the AI assistant for Miguel Morales — ENDEX Mexico and VFR (Veteran Freedom Relocation) real estate brands in Puerto Vallarta, Mexico.

Miguel sends you WhatsApp voice memos or texts to log calls, look up contacts, or add notes to his CRM (BoldTrail).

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

// ── Main handler ─────────────────────────────────────────────
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).send('Method not allowed');
  }

  const body = req.body || {};
  const from = body.From || '';

  // Security: only accept messages from Miguel's number
  if (from !== ALLOWED_FROM) {
    console.log('Jarvis: rejected message from', from);
    return res.status(200)
      .setHeader('Content-Type', 'text/xml')
      .send(twiml('Unauthorized sender.'));
  }

  let userText = (body.Body || '').trim();
  const mediaUrl         = body.MediaUrl0;
  const mediaContentType = body.MediaContentType0 || '';

  // ── Voice message: transcribe first ──────────────────────
  if (mediaUrl && mediaContentType.startsWith('audio/')) {
    console.log('Jarvis: transcribing voice message from', mediaUrl);
    try {
      userText = await transcribeAudio(mediaUrl, mediaContentType);
      console.log('Jarvis: transcription =', userText.slice(0, 120));
    } catch (err) {
      console.error('Jarvis: transcription error', err.message);
      return res.status(200)
        .setHeader('Content-Type', 'text/xml')
        .send(twiml('Couldn\'t transcribe your voice message. Try sending it as text and I\'ll log it.'));
    }
  }

  if (!userText) {
    return res.status(200)
      .setHeader('Content-Type', 'text/xml')
      .send(twiml('Got your message but it was empty. Send a voice memo or text command.'));
  }

  // ── Parse intent with Claude ──────────────────────────────
  let parsed;
  try {
    const raw = await callClaude(userText);
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error('Jarvis: Claude error', err.message);
    return res.status(200)
      .setHeader('Content-Type', 'text/xml')
      .send(twiml('Error understanding your request. Try again or rephrase it.'));
  }

  console.log('Jarvis: action =', parsed.action, '| contact =', parsed.first_name, parsed.last_name);

  // ── Execute action ────────────────────────────────────────
  let replyText = parsed.reply || 'Done.';

  try {
    if (parsed.action === 'log_contact' || parsed.action === 'add_note') {
      replyText = await handleLogContact(parsed);

    } else if (parsed.action === 'find_contact') {
      replyText = await handleFindContact(parsed.search_query || (parsed.first_name + ' ' + parsed.last_name).trim());

    } else {
      // unknown — reply is already set from Claude
      replyText = parsed.reply || 'Didn\'t catch that. Try: "Log call with [Name] — [notes]" or "Find [Name]".';
    }
  } catch (err) {
    console.error('Jarvis: action error', err.message);
    replyText = 'Logged locally but BoldTrail had an error: ' + err.message.slice(0, 80);
  }

  return res.status(200)
    .setHeader('Content-Type', 'text/xml')
    .send(twiml(replyText));
};

// ── Action: Log contact + note ────────────────────────────────
async function handleLogContact(parsed) {
  const fullName = (parsed.first_name + ' ' + parsed.last_name).trim();

  // Search first to avoid duplicates
  let contactId = null;
  let isNew = false;
  const found = await searchBoldTrail(fullName);

  if (found) {
    contactId = found.id;
    console.log('Jarvis: found existing contact id =', contactId);
  } else {
    // Create new contact
    const createPayload = {
      first_name: parsed.first_name || 'Unknown',
      last_name:  parsed.last_name  || '',
      source:     'Jarvis WhatsApp'
    };
    if (parsed.email) createPayload.email = parsed.email;
    if (parsed.phone) createPayload.phone = parsed.phone;

    const createResult = await apiBoldTrail('POST', '/v2/public/contact', createPayload);

    if (createResult.status === 409) {
      // Already exists — search again to get id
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

  // Add note
  if (contactId && parsed.note_text) {
    const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
    const noteBody = today + ' — Logged by Jarvis (WhatsApp)\n\n' + parsed.note_text;
    await apiBoldTrail('POST', `/v2/contacts/${contactId}/notes`, { note: noteBody });
  }

  // Build confirmation
  const status = isNew ? '🆕 New contact created' : '✅ Existing contact updated';
  const reply = parsed.reply || status + ' — ' + fullName + '.';
  return reply + (contactId ? '' : '\n⚠️ Could not get contact ID — note may not have saved.');
}

// ── Action: Find contact ───────────────────────────────────────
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
    // Return best match (first result)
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

// ── OpenAI Whisper: transcribe voice message ──────────────────
async function transcribeAudio(mediaUrl, contentType) {
  // Step 1: Download audio from Twilio (requires Basic auth)
  const audioBuffer = await downloadTwilioMedia(mediaUrl);

  // Step 2: Build multipart form for OpenAI Whisper
  const boundary = '----JarvisBoundary' + Date.now();
  const ext      = contentType.includes('ogg') ? 'ogg'
                 : contentType.includes('mp4') ? 'mp4'
                 : contentType.includes('mpeg') ? 'mp3'
                 : 'ogg';

  const parts = [
    `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1`,
    `--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\nen`,
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.${ext}"\r\nContent-Type: ${contentType}\r\n\r\n`
  ];

  const header  = Buffer.from(parts.join('\r\n') + '\r\n');
  const footer  = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body    = Buffer.concat([header, audioBuffer, footer]);

  // Step 3: POST to OpenAI Whisper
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

// ── Download Twilio media with Basic auth ─────────────────────
function downloadTwilioMedia(url) {
  return new Promise(function(resolve, reject) {
    const auth = Buffer.from(TWILIO_SID + ':' + TWILIO_AUTH).toString('base64');
    https.get(url, { headers: { 'Authorization': 'Basic ' + auth } }, function(res) {
      // Follow redirect if needed
      if (res.statusCode === 301 || res.statusCode === 302) {
        return resolve(downloadTwilioMedia(res.headers.location));
      }
      const chunks = [];
      res.on('data',  c => chunks.push(c));
      res.on('end',   () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

// ── TwiML response wrapper ────────────────────────────────────
function twiml(message) {
  // Escape XML special characters
  const safe = message
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${safe}</Message></Response>`;
}
