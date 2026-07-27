// VFR Lead Intake — Vercel Serverless Function
const https = require('https');

const TOKEN = process.env.BOLDTRAIL_TOKEN ||
  'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.' +
  'eyJzdWIiOjIwMjY0MTUsImlhdCI6MTc4MTIzMTQzMCwiZXhwIjoxODEyNzY3NDMwLCJuYmYiOjE3ODEyMzE0MzAsImF1ZCI6IioiLCJhY3QiOjM3NywianRpIjoiZTg1MDYzYWQ0ZTBhZmFhYmQxNDMzMzVjMzM4ODYzYTAifQ.' +
  'kX2lpGTXE9LyYxYut3j60Uxf1fGDG1SXkFrsT-4Qw7I';

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  var raw = req.body;
  if (!raw || !raw.email) {
    return res.status(400).json({ error: 'email is required' });
  }

  var firstName = raw.first_name || '';
  var lastName  = raw.last_name  || '';
  if (!firstName && raw.name) {
    var parts = raw.name.trim().split(/\s+/);
    firstName = parts[0] || '';
    lastName  = parts.slice(1).join(' ') || '';
  }

  var payload = {
    first_name: firstName,
    last_name:  lastName,
    email:      raw.email
  };
  if (raw.cell_phone_1) payload.phone = raw.cell_phone_1;
  if (raw.source)       payload.source = raw.source;

  console.log('VFR lead:', payload.email, payload.first_name, payload.last_name);

  var result;
  try {
    result = await callBoldTrail(payload);
    console.log('BoldTrail status:', result.status);
  } catch (err) {
    console.error('Network error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }

  if ((result.status >= 200 && result.status < 300) || result.status === 409) {
    return res.status(200).json({ success: true });
  }

  console.error('BoldTrail error:', result.body);
  return res.status(result.status).json({ success: false, error: result.body });
};

function callBoldTrail(payload) {
  return new Promise(function(resolve, reject) {
    var body = JSON.stringify(payload);
    var req = https.request({
      hostname: 'api.kvcore.com',
      path: '/v2/public/contact',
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
