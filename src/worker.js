// Save-code backend for Lucky's Work Timer (Cloudflare Worker + D1).
// The site itself is the static files in public/; this only answers /api/ requests.
//
//   POST /api/claim        { name, data? }  -> { code }          makes a new code like Mike4821
//   GET  /api/data?code=X                   -> { code, data }
//   PUT  /api/data?code=X  <json>           -> { ok: true, data }   merges into what's saved, returns the result
//   POST /api/signup       { name, email }  -> { code }          /start page: new code + Kit subscriber (needs KIT_API_KEY, KIT_FORM_ID)
//
// Needs a D1 database bound with the variable name DB (see wrangler.jsonc).

const MAX_BYTES = 1_500_000;
let ready = false;
let kitFieldReady = false; // set once Kit has the custom field timer_account

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

async function setup(db) {
  if (ready) return;
  await db
    .prepare('CREATE TABLE IF NOT EXISTS users (code TEXT PRIMARY KEY, display TEXT NOT NULL, data TEXT, updated INTEGER, created INTEGER)')
    .run();
  ready = true;
}

const cleanCode = (v) => {
  const s = String(v || '').trim().toLowerCase();
  return /^[a-z]{1,12}\d{4}$/.test(s) ? s : null;
};

function fourDigits() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return String(a[0] % 10000).padStart(4, '0');
}

// Returns the body as a JSON string if it is a valid, reasonably sized JSON object.
function checkData(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null;
  const text = JSON.stringify(value);
  return text.length <= MAX_BYTES ? text : null;
}

// ---- merging, so two devices saving at once never undo each other ----
// Same rules as merge() in public/app.js:
//   days:    the copy of a day changed most recently (d.u) wins
//   goal:    newest goalU wins
//   started: earliest wins
//   run:     the running/paused state changed most recently (runU) wins;
//            for the same running session, the latest "still here" time (seen) wins
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const validRun = (r) => !!r && typeof r === 'object' && typeof r.s === 'number' && typeof r.day === 'string' && DAY_KEY.test(r.day);
const cleanRun = (r) => (validRun(r) ? { s: r.s, seen: typeof r.seen === 'number' ? r.seen : r.s, day: r.day } : null);

function mergeData(base, inc) {
  const out = Object.assign({}, base, { v: 1 });
  const days = Object.assign({}, base.days && typeof base.days === 'object' ? base.days : {});
  const incDays = inc.days && typeof inc.days === 'object' ? inc.days : {};
  for (const k in incDays) {
    const r = incDays[k], l = days[k];
    if (!DAY_KEY.test(k) || !r || !Array.isArray(r.segs)) continue;
    if (!l || (r.u || 0) > (l.u || 0)) days[k] = r;
  }
  out.days = days;
  if ((inc.goalU || 0) > (base.goalU || 0)) {
    out.goal = typeof inc.goal === 'number' ? inc.goal : null;
    out.goalU = inc.goalU;
  }
  if (typeof inc.started === 'string' && DAY_KEY.test(inc.started) && (!base.started || inc.started < base.started)) out.started = inc.started;
  const baseRun = cleanRun(base.run);
  if ((inc.runU || 0) > (base.runU || 0)) {
    out.run = cleanRun(inc.run);
    out.runU = inc.runU;
  } else {
    out.run = baseRun;
    out.runU = base.runU || 0;
    const r = cleanRun(inc.run);
    if (baseRun && r && r.s === baseRun.s && r.seen > baseRun.seen) out.run = Object.assign({}, baseRun, { seen: r.seen });
  }
  return out;
}

async function api(request, env, url) {
  const db = env.DB;
  if (!db) return json({ error: 'not_configured' }, 503);

  const route = url.pathname.slice('/api/'.length);
  const method = request.method;

  try {
    await setup(db);

    if (route === 'claim' && method === 'POST') {
      const body = await request.json().catch(() => null);
      const letters = String((body && body.name) || '').replace(/[^a-z]/gi, '').slice(0, 12);
      if (!letters) return json({ error: 'bad_name' }, 400);
      const name = letters[0].toUpperCase() + letters.slice(1).toLowerCase();
      const data = body && body.data != null ? checkData(body.data) : '{}';
      if (data == null) return json({ error: 'bad_data' }, 400);
      const now = Date.now();
      for (let i = 0; i < 25; i++) {
        const display = name + fourDigits();
        const r = await db
          .prepare('INSERT OR IGNORE INTO users (code, display, data, updated, created) VALUES (?, ?, ?, ?, ?)')
          .bind(display.toLowerCase(), display, data, now, now)
          .run();
        if (r.meta && r.meta.changes === 1) return json({ code: display });
      }
      return json({ error: 'try_again' }, 503);
    }

    // The /start landing page: makes a login like Mike4821, adds the person to Kit with that login
    // in the custom field timer_account, subscribes them to the landing-page form (Kit's welcome
    // automation starts from that), and returns the login so the page can open the timer with it.
    if (route === 'signup' && method === 'POST') {
      const body = await request.json().catch(() => null);
      const email = String((body && body.email) || '').trim().toLowerCase();
      const letters = String((body && body.name) || '').replace(/[^a-z]/gi, '').slice(0, 12);
      if (!letters || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) return json({ error: 'bad_input' }, 400);
      const name = letters[0].toUpperCase() + letters.slice(1).toLowerCase();
      const now = Date.now();
      let code = null;
      for (let i = 0; i < 25 && !code; i++) {
        const display = name + fourDigits();
        const r = await db
          .prepare('INSERT OR IGNORE INTO users (code, display, data, updated, created) VALUES (?, ?, ?, ?, ?)')
          .bind(display.toLowerCase(), display, '{}', now, now)
          .run();
        if (r.meta && r.meta.changes === 1) code = display;
      }
      if (!code) return json({ error: 'try_again' }, 503);
      if (env.KIT_API_KEY && env.KIT_FORM_ID) {
        const kit = async (method, path, payload) => {
          try {
            const r = await fetch('https://api.kit.com/v4/' + path, {
              method,
              headers: { 'content-type': 'application/json', accept: 'application/json', 'X-Kit-Api-Key': env.KIT_API_KEY },
              body: payload ? JSON.stringify(payload) : undefined,
            });
            const text = await r.text();
            if (!r.ok) { console.error('kit', method, path, r.status, text.slice(0, 300)); return null; }
            try { return JSON.parse(text); } catch (e) { return {}; }
          } catch (e) { console.error('kit', method, path, String(e)); return null; }
        };
        // Make sure the custom field timer_account exists in Kit (made once, if missing).
        if (!kitFieldReady) {
          const list = await kit('GET', 'custom_fields?per_page=1000');
          const has = list && (list.custom_fields || []).some((f) => f.key === 'timer_account');
          if (has) kitFieldReady = true;
          else if (list) {
            const made = await kit('POST', 'custom_fields', { label: 'timer_account' });
            if (made) { kitFieldReady = true; console.log('kit custom field made', made.custom_field && made.custom_field.key); }
          }
        }
        // Field first, then the form, so the welcome email already has their login in it.
        const sub = await kit('POST', 'subscribers', { email_address: email, first_name: name, fields: { timer_account: code } });
        const added = await kit('POST', 'forms/' + env.KIT_FORM_ID + '/subscribers', { email_address: email });
        const saved = sub && sub.subscriber && sub.subscriber.fields ? sub.subscriber.fields.timer_account : null;
        console.log('kit signup', sub && sub.subscriber ? sub.subscriber.id : 'no subscriber', 'timer_account=' + saved, added ? 'form ok' : 'form failed');
      } else {
        console.error('kit not configured: KIT_API_KEY or KIT_FORM_ID missing');
      }
      return json({ code });
    }

    if (route === 'data') {
      const code = cleanCode(url.searchParams.get('code'));
      if (!code) return json({ error: 'bad_code' }, 400);

      if (method === 'GET') {
        const row = await db.prepare('SELECT display, data FROM users WHERE code = ?').bind(code).first();
        if (!row) return json({ error: 'not_found' }, 404);
        let data = {};
        try { data = JSON.parse(row.data || '{}'); } catch (e) { /* keep empty */ }
        return json({ code: row.display, data });
      }

      if (method === 'PUT') {
        const incoming = await request.json().catch(() => null);
        if (checkData(incoming) == null) return json({ error: 'bad_data' }, 400);
        // Merge into what is already saved instead of replacing it, so a phone and a computer
        // saving at the same moment can't undo each other. If someone else saved between our
        // read and our write, read again and redo the merge.
        for (let attempt = 0; attempt < 4; attempt++) {
          const row = await db.prepare('SELECT data, updated FROM users WHERE code = ?').bind(code).first();
          if (!row) return json({ error: 'not_found' }, 404);
          let base = {};
          try { base = JSON.parse(row.data || '{}') || {}; } catch (e) { /* keep empty */ }
          // A login whose saved data has "locked": true is read-only. The example login uses this so nobody can change it.
          if (base.locked === true) return json({ error: 'not_found' }, 404);
          const merged = mergeData(base, incoming);
          const text = JSON.stringify(merged);
          if (text.length > MAX_BYTES) return json({ error: 'bad_data' }, 400);
          const r = await db
            .prepare(`UPDATE users SET data = ?, updated = ? WHERE code = ? AND updated IS ? AND substr(data, 1, 14) != '{"locked":true'`)
            .bind(text, Math.max(Date.now(), (row.updated || 0) + 1), code, row.updated)
            .run();
          if (r.meta && r.meta.changes === 1) return json({ ok: true, data: merged });
        }
        return json({ error: 'try_again' }, 503);
      }
    }

    return json({ error: 'not_found' }, 404);
  } catch (e) {
    return json({ error: 'server_error' }, 500);
  }
}

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    return url.pathname.startsWith('/api/') ? api(request, env, url) : env.ASSETS.fetch(request);
  },
};
