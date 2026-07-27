// VFR Lead Intake — Netlify Serverless Function
// Transparent proxy: receives payload from browser, forwards to BoldTrail server-side
// Fixes CORS — browser calls /.netlify/functions/submit-lead (same domain), never kvcore.com directly

const https = require('https');

const BOLDTRAIL_TOKEN = process.env.BOLDTRAIL_TOKEN ||
  'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.eyJzdWIiOjIwMjY0MTUsImlhdCI6MTc4MTIzMTQzMCwiZXhwIjoxODEyNzY3NDMwLCJuYmYiOjE3ODEyMzE0MzAsImF1ZCI6IioiLCJhY3QiOjM3NywianRpIjoiZTg1MDYzYWQ0ZTBhZmFhYmQxNDMzMzVjMzM4ODYzYTAifQ.kX2lpGTXE9LyYxYut3j60Uxf1fGDG1SXkFrsT-4Qw7I';

exports.handler = async function(event) {

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: corsHeaders(), body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return respond(405, { error: 'Method not allowed' });
  }

  let payload;
  try {
    payload = JSON.parse(event.body);
  } catch (e) {
    return respond(400, { error: 'Invalid JSON body' });
  }

  if (!payload.email) {
    return respond(400, { error: 'email is required' });
  }

  console.log('VFR lead incoming:', payload.email, payload.name);

  try {
    const result = await postToBoldTrail(payload);
    console.log('BoldTrail status:', result.status);

    if (result.status >= 200 && result.status < 300) {
      return respond(200, { success: true });
    } else {
      console.error('BoldTrail error body:', result.body);
      return respond(result.status, { success: false, error: result.body });
    }
  } catch (err) {
    console.error('Network error:', err.message);
    return respond(500, { success: false, error: err.message });
  }
};

function postToBoldTrail(payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const options = {
      hostname: 'api.kvcore.com',
      path:     '/v2/public/contacts',
      method:   'POST',
      headers: {
        'Authorization': `Bearer ${BOLDTRAIL_TOKEN}`,
        'Content-Type':  'application/json',
        'Accept':        'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}

function respond(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
    body: JSON.stringify(body)
  };
}
