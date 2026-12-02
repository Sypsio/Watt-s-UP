// Netlify function: keeps the Strava client secret off the public page.
// Put this file in your repository at: netlify/functions/strava.js
// Environment variables needed in Netlify: STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET,
// and for the calendar sync: SUPABASE_URL, SUPABASE_SERVICE_KEY, STRAVA_ATHLETE_ID, CALENDAR_SECRET

const crypto = require('crypto');
const sign = (aid) => crypto.createHmac('sha256', process.env.CALENDAR_SECRET).update('calendar:' + aid).digest('hex');

// Writes a finished ride into the coach calendar (Supabase). Only accepts requests
// carrying a proof that was issued when HER Strava account connected.
async function toCalendar(b, out) {
  const { SUPABASE_URL: url, SUPABASE_SERVICE_KEY: key, CALENDAR_SECRET: sec, STRAVA_ATHLETE_ID: aid } = process.env;
  if (!url || !key || !sec || !aid) return out(500, { message: 'Calendar settings are missing in Netlify' });
  const want = Buffer.from(sign(aid)), got = Buffer.from(String(b.cal || ''));
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return out(403, { message: 'Not allowed' });

  const r = b.ride || {};
  const num = (v, min, max) => (Number.isFinite(+v) && +v >= min && +v <= max ? Math.round(+v) : null);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(r.day) ? r.day : null;
  const mins = num(r.seconds / 60, 1, 1440);
  if (!day || !mins || !r.id) return out(400, { message: 'Bad ride data' });

  const row = {
    done: true,
    actual_minutes: mins,
    avg_watts: num(r.avg_watts, 0, 3000),
    avg_hr: r.avg_hr == null ? null : num(r.avg_hr, 30, 250),
    source: 'wattsup',
    external_id: String(r.id).slice(0, 64),
  };
  const h = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
  const api = url.replace(/\/$/, '') + '/rest/v1/workouts';

  const dup = await (await fetch(api + '?select=id&external_id=eq.' + encodeURIComponent(row.external_id), { headers: h })).json();
  if (!Array.isArray(dup)) return out(502, { message: 'Calendar lookup failed: ' + JSON.stringify(dup).slice(0, 200) });
  if (dup.length) return out(200, { status: 'already in calendar' });

  const pl = await (await fetch(api + '?select=id&sport=eq.Bike&done=eq.false&day=eq.' + day + '&order=created_at.asc&limit=1', { headers: h })).json();
  const planned = Array.isArray(pl) && pl.length ? pl[0].id : null;
  const resp = planned
    ? await fetch(api + '?id=eq.' + planned, { method: 'PATCH', headers: h, body: JSON.stringify(row) })
    : await fetch(api, { method: 'POST', headers: h, body: JSON.stringify({ ...row, day, sport: 'Bike', title: String(r.name || 'Free ride').slice(0, 80), description: '' }) });
  if (!resp.ok) return out(502, { message: 'Calendar save failed: ' + (await resp.text()).slice(0, 200) });
  return out(200, { status: planned ? 'filled planned workout' : 'added' });
}

exports.handler = async (event) => {
  const out = (code, body) => ({
    statusCode: code,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (event.httpMethod !== 'POST') return out(405, { error: 'POST only' });

  let b;
  try { b = JSON.parse(event.body || '{}'); }
  catch (e) { return out(400, { error: 'Bad request' }); }

  const id = process.env.STRAVA_CLIENT_ID;
  const secret = process.env.STRAVA_CLIENT_SECRET;
  if (!id || !secret) return out(500, { message: 'Strava keys are missing in Netlify settings' });

  try {
    if (b.action === 'config') return out(200, { client_id: id });

    if (b.action === 'token' || b.action === 'refresh') {
      const p = new URLSearchParams({ client_id: id, client_secret: secret });
      if (b.action === 'token') {
        p.set('code', b.code);
        p.set('grant_type', 'authorization_code');
      } else {
        p.set('refresh_token', b.refresh_token);
        p.set('grant_type', 'refresh_token');
      }
      const r = await fetch('https://www.strava.com/oauth/token', { method: 'POST', body: p });
      const j = await r.json();
      if (!r.ok) return out(r.status, { message: j.message || 'Token error' });
      const res = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: j.expires_at };
      if (b.action === 'token') {
        if (!process.env.CALENDAR_SECRET || !process.env.STRAVA_ATHLETE_ID) res.cal_status = 'CALENDAR_SECRET or STRAVA_ATHLETE_ID is missing in Netlify';
        else if (!j.athlete || String(j.athlete.id) !== String(process.env.STRAVA_ATHLETE_ID)) res.cal_status = 'Strava says this account ID is ' + (j.athlete && j.athlete.id) + ', Netlify has ' + process.env.STRAVA_ATHLETE_ID;
        else res.cal = sign(j.athlete.id);
      }
      return out(200, res);
    }

    if (b.action === 'calendar') return await toCalendar(b, out);

    const auth = { Authorization: 'Bearer ' + b.access_token };

    if (b.action === 'upload') {
      const f = new FormData();
      f.append('file', new Blob([b.tcx], { type: 'application/xml' }), 'ride.tcx');
      f.append('data_type', 'tcx');
      f.append('name', b.name || 'Ride');
      f.append('trainer', '1');
      f.append('activity_type', 'ride');
      f.append('external_id', b.external_id || String(Date.now()));
      const r = await fetch('https://www.strava.com/api/v3/uploads', { method: 'POST', headers: auth, body: f });
      const j = await r.json();
      return r.ok ? out(200, j) : out(r.status, { message: j.message || 'Upload error' });
    }

    if (b.action === 'status') {
      const r = await fetch('https://www.strava.com/api/v3/uploads/' + encodeURIComponent(b.id), { headers: auth });
      const j = await r.json();
      return out(r.ok ? 200 : r.status, j);
    }

    return out(400, { error: 'Unknown action' });
  } catch (e) {
    return out(500, { message: e.message });
  }
};
