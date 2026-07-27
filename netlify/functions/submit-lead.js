// VFR Lead Intake — Netlify Serverless Function
const https = require('https');

const TOKEN = process.env.BOLDTRAIL_TOKEN ||
  'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.' +
  'eyJzdWIiOjIwMjY0MTUsImlhdCI6MTc4MTIzMTQzMCwiZXhwIjoxODEyNzY3NDMwLCJuYmYiOjE3ODEyMzE0MzAsImF1ZCI6IioiLCJhY3QiOjM3NywianRpIjoiZTg1MDYzYWQ0ZTBhZmFhYmQxNDMzMzVjMzM4ODYzYTAifQ.' +
  'kX2lpGTXE9LyYxYut3j60Uxf1fGDG1SXkFrsT-4Qw7I';

exports.handler = async function(event) {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: corsHeaders(), body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return respond(405, { error: 'Method not allowed' });
  }

  var raw;
  try { raw = JSON.parse(event.body); }
  catch (e) { return respond(400, { error: 'Invalid JSON body' }); }

  if (!raw.email) { return respond(400, { error: 'email is required' }); }

  // Split combined name if needed
  var firstName = raw.first_name || '';
  var lastName  = raw.last_name  || '';
  if (!firstName && raw.name) {
    var parts = raw.name.trim().split(/\s+/);
    firstName = parts[0] || '';
    lastName  = parts.slice(1).join(' ') || '';
  }

  // Send only fields BoldTrail's /v2/public/contact is known to accept
  var payload = {
    first_name: firstName,
    last_name:  lastName,
    email:      raw.email
  };
  if (raw.cell_phone_1) payload.phone = raw.cell_phone_1;
  if (raw.source)       payload.source = raw.source;

  console.log('VFR lead:', payload.email, payload.first_name, payload.last_name);
  console.log('Payload:', JSON.stringify(payload));

  var result;
  try {
    result = await call(payload, '/v2/public/contact');
    console.log('BoldTrail status:', result.status);
  } catch (err) {
    console.error('Network error:', err.message);
    return respond(500, { success: false, error: err.message });
  }

  // 2xx = created, 409 = already exists — both are fine
  if ((result.status >= 200 && result.status < 300) || result.status === 409) {
    console.log('Lead captured successfully');
    return respond(200, { success: true });
  }

  console.error('BoldTrail error:', result.body);
  return respond(result.status, { success: false, error: result.body });
};

function call(payload, path) {
  return new Promise(function(resolve, reject) {
    var body = JSON.stringify(payload);
    var req = https.request({
      hostname: 'api.kvcore.com',
      path: path,
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + TOKEN,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, function(res) {
      var d = '';
      res.on('data', function(c) { d += c; });
      res.on('end', function() { resolve({ status: res.statusCode, body: d }); });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}

function respond(code, body) {
  return { statusCode: code, headers: corsHeaders(), body: JSON.stringify(body) };
}
