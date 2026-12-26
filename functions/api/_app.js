// 2DWeb API. Every client-facing query carries the client id of the member who is
// signed in, so one client can never read or change another's data.
// `handle(request, env)` is pure enough to test in Node with a stand-in database.

const J = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, headers),
});
const bad = (msg, status = 400, headers) => J({ error: msg }, status, headers);
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const rnd = (n = 16) => hex(crypto.getRandomValues(new Uint8Array(n)));
const enc = (s) => new TextEncoder().encode(s);
const sha = async (s) => hex(await crypto.subtle.digest('SHA-256', enc(s)));
function same(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const today = (tz) => new Date(Date.now() + (tz || 0) * 3600e3).toISOString().slice(0, 10);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(Date.parse(s + 'T00:00:00Z'));
const text = (v, n) => (v == null ? null : String(v).trim().slice(0, n) || null);
const intOrNull = (v) => (v === '' || v == null || isNaN(+v) ? null : Math.round(+v));
const flag = (v) => (v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0);
const okImg = (s) => !s || /^https:\/\/[^\s]+$/.test(s) || /^\/[A-Za-z0-9._\/-]+$/.test(s);

async function body(req) { try { return await req.json(); } catch { return {}; } }
async function log(db, clientId, what, ref, before, after) {
  await db.prepare('INSERT INTO changes (client_id, what, ref, before, after) VALUES (?, ?, ?, ?, ?)')
    .bind(clientId, what, ref || null, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null).run();
}

// ---- field checks: return { v } (values to save) or { error }
function checkItem(b, partial) {
  const v = {};
  if (!partial || 'name' in b) { v.name = text(b.name, 120); if (!v.name) return { error: 'Name is required' }; }
  if ('cat' in b) v.cat = text(b.cat, 60);
  if ('price' in b) {
    v.price = intOrNull(b.price);
    if (v.price != null && (v.price < 0 || v.price > 1e9)) return { error: 'Price must be a positive number' };
  }
  if ('desc' in b) v.desc = text(b.desc, 600);
  if ('img' in b) { v.img = text(b.img, 300); if (!okImg(v.img)) return { error: 'Photo must be a link starting with https://' }; }
  if ('soldout' in b) v.soldout = flag(b.soldout);
  if ('active' in b) v.active = flag(b.active);
  if ('sort' in b) v.sort = intOrNull(b.sort) || 0;
  return { v };
}
const ORDER_KINDS = ['dine_in', 'takeaway', 'delivery'];
const ORDER_STATUSES = ['new', 'preparing', 'ready', 'served', 'cancelled'];
const BOOKING_STATUSES = ['pending', 'confirmed', 'seated', 'cancelled', 'no_show'];
// An order is created whole, with its items: the kitchen needs the full ticket at once, not a draft built field by field.
function checkOrder(b) {
  const v = {};
  v.customer = text(b.customer, 120);
  v.phone = text(b.phone, 40);
  v.table_no = text(b.table_no, 20);
  v.kind = ORDER_KINDS.includes(b.kind) ? b.kind : 'dine_in';
  v.note = text(b.note, 300);
  const items = [];
  let total = 0;
  if (Array.isArray(b.items)) for (const it of b.items.slice(0, 50)) {
    const name = text(it && it.name, 120);
    if (!name) continue;
    const qty = Math.max(1, Math.min(99, intOrNull(it.qty) || 1));
    const price = intOrNull(it.price);
    items.push({ name, qty, price });
    if (price != null) total += price * qty;
  }
  if (!items.length) return { error: 'At least one item is required' };
  return { v, items, total };
}
// A later change to an order never touches its items or its total: that would rewrite what the kitchen already made.
function checkOrderPatch(b) {
  const v = {};
  if ('customer' in b) v.customer = text(b.customer, 120);
  if ('phone' in b) v.phone = text(b.phone, 40);
  if ('table_no' in b) v.table_no = text(b.table_no, 20);
  if ('kind' in b && ORDER_KINDS.includes(b.kind)) v.kind = b.kind;
  if ('note' in b) v.note = text(b.note, 300);
  if ('status' in b && ORDER_STATUSES.includes(b.status)) v.status = b.status;
  if ('pay_status' in b && (b.pay_status === 'unpaid' || b.pay_status === 'paid')) {
    v.pay_status = b.pay_status;
    v.pay_method = v.pay_status === 'paid' ? text(b.pay_method, 30) : null;
  }
  return { v };
}
function checkBooking(b, partial) {
  const v = {};
  if (!partial || 'name' in b) { v.name = text(b.name, 120); if (!v.name) return { error: 'Name is required' }; }
  if ('phone' in b) v.phone = text(b.phone, 40);
  if ('party' in b) v.party = intOrNull(b.party);
  if (!partial || 'date' in b) { v.date = text(b.date, 10); if (!isDate(v.date)) return { error: 'The date must look like 2026-12-30' }; }
  if (!partial || 'time' in b) { v.time = text(b.time, 5); if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v.time || '')) return { error: 'The time must look like 14:30' }; }
  if ('note' in b) v.note = text(b.note, 300);
  if ('status' in b && BOOKING_STATUSES.includes(b.status)) v.status = b.status;
  return { v };
}
function checkPromo(b, partial) {
  const v = {};
  if (!partial || 'title' in b) { v.title = text(b.title, 120); if (!v.title) return { error: 'Title is required' }; }
  if ('text' in b) v.text = text(b.text, 600);
  if ('discount_pct' in b) {
    v.discount_pct = intOrNull(b.discount_pct);
    if (v.discount_pct != null && (v.discount_pct < 0 || v.discount_pct > 100)) return { error: 'Discount must be between 0 and 100' };
  }
  if ('code' in b) v.code = text(b.code, 30);
  for (const k of ['starts', 'ends']) {
    if (k in b) { v[k] = text(b[k], 10); if (v[k] && !isDate(v[k])) return { error: `${k === 'starts' ? 'Start' : 'End'} date must look like 2026-12-31` }; }
  }
  if (v.starts && v.ends && v.ends < v.starts) return { error: 'The end date is before the start date' };
  if ('active' in b) v.active = flag(b.active);
  return { v };
}

async function update(db, table, id, clientId, v) {
  const keys = Object.keys(v);
  if (!keys.length) return;
  await db.prepare(`UPDATE ${table} SET ${keys.map((k) => `"${k}" = ?`).join(', ')}, updated = datetime('now') WHERE id = ? AND client_id = ?`)
    .bind(...keys.map((k) => v[k]), id, clientId).run();
}

const cleanEmail = (v) => {
  const e = String(v || '').trim().toLowerCase();
  return e.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) ? e : null;
};
// A site belongs to one email. Its short name is made from the business name and never changes, because the
// client's website asks for it; a number is added when it is taken. (pw_hash and pw_salt: columns of the old
// passwords, empty since every member signs in with a Djinja-C account.)
async function newClient(db, name, tz, email, slug) {
  const base = slug || name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'site';
  for (let i = 1; i < 1000; i++) {
    await db.prepare("INSERT INTO clients (slug, name, tz_hours, email, pw_hash, pw_salt) VALUES (?, ?, ?, ?, '', '') ON CONFLICT DO NOTHING").bind(i > 1 ? base + '-' + i : base, name, tz, email).run();
    const cl = await db.prepare('SELECT * FROM clients WHERE email = ?').bind(email).first();
    if (cl) return cl; // this one, or the one the same person's other tab made a moment ago
  }
}

// ---- Who is asking. The app sends its Djinja-C sign-in (dj_...). djinja-c.com says whose it is and whether the plan
// opens 2DWeb. For a paying member that answer is kept ten minutes, and it counts for 14 days while djinja-c.com
// cannot be reached. Nothing the browser says about the email or the plan is believed.
const paid = (c) => !!c.plan && (!c.paid_until || c.paid_until >= today(0));
const NOBODY = { status: 401, need: 'signin', error: 'Please sign in' }, UNPAID = { status: 402, need: 'pay', error: 'Your 2DWeb subscription is not active.' };
async function accountMe(token) {
  const r = await fetch('https://djinja-c.com/api/account/me', { headers: { authorization: 'Bearer ' + token } });
  return r.ok ? r.json() : r.status === 401 ? null : undefined;
}
const remember = (db, hash, id) => db.prepare("INSERT INTO sessions (hash, client_id, expires) VALUES (?, ?, datetime('now', '+14 days')) ON CONFLICT (hash) DO UPDATE SET client_id = excluded.client_id, expires = excluded.expires").bind(hash, id).run();
// -> the member's row of `clients`; { hash, email, plan } for a paying member who has no site yet; or { error, status, need }
async function member(request, env) {
  const db = env.DB, token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!/^dj_[\w-]{20,200}$/.test(token)) return NOBODY;
  const hash = await sha(token);
  const known = await db.prepare("SELECT c.*, s.expires > datetime('now', '+14 days', '-10 minutes') AS fresh FROM sessions s JOIN clients c ON c.id = s.client_id WHERE s.hash = ? AND s.expires > datetime('now') AND c.active = 1").bind(hash).first();
  if (known && known.fresh && paid(known)) return known;
  let me;
  try { me = await (env.accountMe || accountMe)(token); } catch { /* no answer */ }
  if (me === null) { await db.prepare('DELETE FROM sessions WHERE hash = ?').bind(hash).run(); return NOBODY; }
  const email = me && cleanEmail(me.email);
  if (!email) return known || { status: 503, error: 'djinja-c.com did not answer. Try again in a moment.' };
  const has = (me.apps && me.apps['2dweb']) || null, plan = has && (has.plan || 'active'), until = has && (has.until || null);
  const cl = await db.prepare('SELECT * FROM clients WHERE email = ?').bind(email).first();
  if (!cl) return has ? { hash, email, plan, paid_until: until } : { ...UNPAID, email };
  if (!cl.active) return { status: 403, error: 'This website is switched off. Write to hello@djinja-c.com.' };
  await db.prepare('UPDATE clients SET plan = ?, paid_until = ? WHERE id = ?').bind(plan, until, cl.id).run();
  await remember(db, hash, cl.id);
  return Object.assign(cl, { plan, paid_until: until });
}

export async function handle(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
  const method = request.method;
  const [a, b2, c2] = path;

  // ---- public: what a client's website reads
  if (a === 'public' && b2 && method === 'GET') {
    const cl = await db.prepare('SELECT * FROM clients WHERE slug = ? AND active = 1').bind(b2).first();
    if (!cl) return bad('Unknown site', 404);
    const day = today(cl.tz_hours);
    const items = await db.prepare('SELECT ref, cat, name, price, desc, img, soldout FROM items WHERE client_id = ? AND active = 1 ORDER BY sort, id').bind(cl.id).all();
    const promos = await db.prepare("SELECT title, text, discount_pct, code, starts, ends FROM promos WHERE client_id = ? AND active = 1 AND (starts IS NULL OR starts <= ?) AND (ends IS NULL OR ends >= ?) ORDER BY id DESC").bind(cl.id, day, day).all();
    return J({ client: cl.name, items: items.results, promos: promos.results },
      200, { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=30' });
  }
  // A guest places an order or asks for a booking from the client's OWN website, with no sign-in:
  // the client's site calls these, exactly as it already reads /api/public/:slug for its menu.
  if (a === 'public' && b2 && c2 === 'order' && method === 'POST') {
    const cl = await db.prepare('SELECT * FROM clients WHERE slug = ? AND active = 1').bind(b2).first();
    if (!cl) return bad('Unknown site', 404);
    const key = 'pub-order|' + (request.headers.get('cf-connecting-ip') || 'x');
    const recent = await db.prepare("SELECT COUNT(*) AS n FROM login_fails WHERE key = ? AND at > datetime('now', '-10 minutes')").bind(key).first();
    if (recent && recent.n >= 10) return bad('Too many orders from here. Try again shortly.', 429, { 'access-control-allow-origin': '*' });
    await db.prepare('INSERT INTO login_fails (key) VALUES (?)').bind(key).run();
    const k = checkOrder(await body(request));
    if (k.error) return bad(k.error, 400, { 'access-control-allow-origin': '*' });
    const mx = await db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM orders WHERE client_id = ?').bind(cl.id).first();
    const f = k.v;
    const r = await db.prepare('INSERT INTO orders (client_id, number, customer, phone, table_no, kind, note, total, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(cl.id, mx.n, f.customer, f.phone, f.table_no, f.kind, f.note, k.total, 'website').run();
    const oid = r.meta ? r.meta.last_row_id : undefined;
    for (const it of k.items) await db.prepare('INSERT INTO order_items (order_id, name, qty, price) VALUES (?, ?, ?, ?)').bind(oid, it.name, it.qty, it.price).run();
    await log(db, cl.id, 'order added', 'Order #' + mx.n, null, { items: k.items, source: 'website' });
    return J({ ok: true, number: mx.n }, 201, { 'access-control-allow-origin': '*' });
  }
  if (a === 'public' && b2 && c2 === 'booking' && method === 'POST') {
    const cl = await db.prepare('SELECT * FROM clients WHERE slug = ? AND active = 1').bind(b2).first();
    if (!cl) return bad('Unknown site', 404);
    const key = 'pub-booking|' + (request.headers.get('cf-connecting-ip') || 'x');
    const recent = await db.prepare("SELECT COUNT(*) AS n FROM login_fails WHERE key = ? AND at > datetime('now', '-10 minutes')").bind(key).first();
    if (recent && recent.n >= 10) return bad('Too many requests from here. Try again shortly.', 429, { 'access-control-allow-origin': '*' });
    await db.prepare('INSERT INTO login_fails (key) VALUES (?)').bind(key).run();
    const k = checkBooking(await body(request), false);
    if (k.error) return bad(k.error, 400, { 'access-control-allow-origin': '*' });
    const f = Object.assign({ phone: null, party: null, note: null }, k.v);
    const r = await db.prepare('INSERT INTO bookings (client_id, name, phone, party, date, time, note, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(cl.id, f.name, f.phone, f.party, f.date, f.time, f.note, 'website').run();
    await log(db, cl.id, 'booking added', f.name, null, Object.assign({ source: 'website' }, f));
    return J({ ok: true }, 201, { 'access-control-allow-origin': '*' });
  }
  if (a === 'public' && method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' } });

  // ---- master (Carlos): prepare a site for a client, who then opens it with their Djinja-C account
  if (a === 'master') {
    if (!same(request.headers.get('x-admin-secret') || '', env.ADMIN_SECRET || '')) return bad('Not allowed', 401);
    if (b2 === 'clients' && !c2 && method === 'GET') {
      const r = await db.prepare('SELECT slug, name, email, plan, paid_until, tz_hours, active, created FROM clients ORDER BY id').all();
      return J({ clients: r.results });
    }
    if (b2 === 'clients' && !c2 && method === 'POST') {
      const b = await body(request);
      const slug = text(b.slug, 40);
      const name = text(b.name, 120);
      if (!slug || !/^[a-z0-9-]+$/.test(slug)) return bad('Site name: lowercase letters, numbers and dashes only');
      if (!name) return bad('Business name is required');
      const email = cleanEmail(b.email);
      if (!email) return bad("The owner's email is required: they open the site with the Djinja-C account of that email");
      if (await db.prepare('SELECT 1 AS x FROM clients WHERE slug = ?').bind(slug).first()) return bad('That site already exists', 409);
      if (await db.prepare('SELECT 1 AS x FROM clients WHERE email = ?').bind(email).first()) return bad('That email already has a site', 409);
      await newClient(db, name, intOrNull(b.tz_hours) || 0, email, slug);
      return J({ slug, email }, 201);
    }
    if (b2 === 'clients' && c2 && path[3] === 'import' && method === 'POST') {
      const cl = await db.prepare('SELECT id FROM clients WHERE slug = ?').bind(c2).first();
      if (!cl) return bad('Unknown site', 404);
      const b = await body(request);
      if (!Array.isArray(b.items) || !b.items.length || b.items.length > 1000) return bad('Send items: [...] (1 to 1000)');
      let n = 0;
      for (const it of b.items) {
        const ref = text(it.ref || it.id, 80);
        const k = checkItem(it, false);
        if (!ref || k.error) continue;
        const f = Object.assign({ cat: null, price: null, desc: null, img: null }, k.v);
        await db.prepare('INSERT INTO items (client_id, ref, cat, name, price, desc, img, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (client_id, ref) DO NOTHING')
          .bind(cl.id, ref, f.cat, f.name, f.price, f.desc, f.img, n).run();
        n++;
      }
      return J({ imported: n });
    }
    return bad('Not found', 404);
  }

  // ---- everything below is for the member who is signed in
  const who = await member(request, env);
  if (who.error) return J({ error: who.error, need: who.need, email: who.email }, who.status);
  const cid = who.id, subscribed = paid(who);
  if (a === 'me' && method === 'GET') return J({ slug: who.slug, name: who.name, email: who.email, subscribed });
  // Changing anything needs the plan. Reading what you made never does.
  if (method !== 'GET' && !subscribed) return J({ error: UNPAID.error, need: 'pay', email: who.email }, 402);
  // The first visit gives the business name, and that makes the site. Later the same call changes the name.
  if (a === 'me' && method === 'PUT') {
    const b = await body(request), name = text(b.name, 120), tz = intOrNull(b.tz_hours), hours = tz != null && Math.abs(tz) <= 14 ? tz : who.tz_hours || 0;
    if (!name) return bad('Your business name is required');
    if (cid) {
      await db.prepare('UPDATE clients SET name = ?, tz_hours = ? WHERE id = ?').bind(name, hours, cid).run();
      if (name !== who.name) await log(db, cid, 'name changed', name, { name: who.name }, { name });
      return J({ slug: who.slug, name, email: who.email, subscribed });
    }
    const cl = await newClient(db, name, hours, who.email);
    await db.prepare('UPDATE clients SET plan = ?, paid_until = ? WHERE id = ?').bind(who.plan, who.paid_until, cl.id).run();
    await remember(db, who.hash, cl.id);
    return J({ slug: cl.slug, name: cl.name, email: cl.email, subscribed: true }, 201);
  }
  if (!cid) return bad('Your business name is required', 409);
  if (a === 'history' && method === 'GET') {
    const r = await db.prepare('SELECT id, what, ref, before, after, at FROM changes WHERE client_id = ? ORDER BY id DESC LIMIT 100').bind(cid).all();
    return J({ changes: r.results });
  }

  // items
  if (a === 'items') {
    if (!b2 && method === 'GET') {
      const r = await db.prepare('SELECT * FROM items WHERE client_id = ? ORDER BY sort, id').bind(cid).all();
      return J({ items: r.results });
    }
    if (!b2 && method === 'POST') {
      const b = await body(request);
      const k = checkItem(b, false);
      if (k.error) return bad(k.error);
      let ref = (text(b.ref, 80) || k.v.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'item').slice(0, 60);
      if (await db.prepare('SELECT 1 AS x FROM items WHERE client_id = ? AND ref = ?').bind(cid, ref).first()) ref = `${ref}-${rnd(2)}`;
      const f = Object.assign({ cat: null, price: null, desc: null, img: null, soldout: 0, active: 1 }, k.v);
      const mx = await db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM items WHERE client_id = ?').bind(cid).first();
      const r = await db.prepare('INSERT INTO items (client_id, ref, cat, name, price, desc, img, soldout, active, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(cid, ref, f.cat, f.name, f.price, f.desc, f.img, f.soldout, f.active, 'sort' in k.v ? k.v.sort : mx.n).run();
      await log(db, cid, 'item added', ref, null, f);
      return J({ id: r.meta ? r.meta.last_row_id : undefined, ref }, 201);
    }
    if (b2 && /^\d+$/.test(b2)) {
      const row = await db.prepare('SELECT * FROM items WHERE id = ? AND client_id = ?').bind(+b2, cid).first();
      if (!row) return bad('Not found', 404);
      if (method === 'PUT') {
        const k = checkItem(await body(request), true);
        if (k.error) return bad(k.error);
        await update(db, 'items', row.id, cid, k.v);
        await log(db, cid, 'item changed', row.ref, pick(row, k.v), k.v);
        return J({ ok: true });
      }
      if (method === 'DELETE') {
        await db.prepare('DELETE FROM items WHERE id = ? AND client_id = ?').bind(row.id, cid).run();
        await log(db, cid, 'item deleted', row.ref, row, null);
        return J({ ok: true });
      }
    }
  }

  // promotions
  if (a === 'promos') {
    if (!b2 && method === 'GET') {
      const r = await db.prepare('SELECT * FROM promos WHERE client_id = ? ORDER BY id DESC').bind(cid).all();
      return J({ promos: r.results, today: today(who.tz_hours) });
    }
    if (!b2 && method === 'POST') {
      const k = checkPromo(await body(request), false);
      if (k.error) return bad(k.error);
      const f = Object.assign({ text: null, discount_pct: null, code: null, starts: null, ends: null, active: 1 }, k.v);
      const r = await db.prepare('INSERT INTO promos (client_id, title, text, discount_pct, code, starts, ends, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(cid, f.title, f.text, f.discount_pct, f.code, f.starts, f.ends, f.active).run();
      await log(db, cid, 'promotion added', f.title, null, f);
      return J({ id: r.meta ? r.meta.last_row_id : undefined }, 201);
    }
    if (b2 && /^\d+$/.test(b2)) {
      const row = await db.prepare('SELECT * FROM promos WHERE id = ? AND client_id = ?').bind(+b2, cid).first();
      if (!row) return bad('Not found', 404);
      if (method === 'PUT') {
        const nb = await body(request);
        const k = checkPromo(nb, true);
        if (k.error) return bad(k.error);
        const st = 'starts' in k.v ? k.v.starts : row.starts, en = 'ends' in k.v ? k.v.ends : row.ends;
        if (st && en && en < st) return bad('The end date is before the start date');
        await update(db, 'promos', row.id, cid, k.v);
        await log(db, cid, 'promotion changed', row.title, pick(row, k.v), k.v);
        return J({ ok: true });
      }
      if (method === 'DELETE') {
        await db.prepare('DELETE FROM promos WHERE id = ? AND client_id = ?').bind(row.id, cid).run();
        await log(db, cid, 'promotion deleted', row.title, row, null);
        return J({ ok: true });
      }
    }
  }

  // orders: the kitchen and the till, in one board. An order from the client's own
  // website lands here with source = 'website'; one added by staff with source = 'staff'.
  if (a === 'orders') {
    if (!b2 && method === 'GET') {
      const st = url.searchParams.get('status');
      const r = st && ORDER_STATUSES.includes(st)
        ? await db.prepare('SELECT * FROM orders WHERE client_id = ? AND status = ? ORDER BY id DESC').bind(cid, st).all()
        : await db.prepare('SELECT * FROM orders WHERE client_id = ? ORDER BY id DESC LIMIT 300').bind(cid).all();
      const orders = r.results;
      if (orders.length) {
        const ids = orders.map((o) => o.id);
        const its = await db.prepare(`SELECT * FROM order_items WHERE order_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
        const byOrder = {};
        for (const it of its.results) (byOrder[it.order_id] = byOrder[it.order_id] || []).push(it);
        orders.forEach((o) => { o.items = byOrder[o.id] || []; });
      }
      return J({ orders });
    }
    if (!b2 && method === 'POST') {
      const k = checkOrder(await body(request));
      if (k.error) return bad(k.error);
      const mx = await db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM orders WHERE client_id = ?').bind(cid).first();
      const f = k.v;
      const r = await db.prepare('INSERT INTO orders (client_id, number, customer, phone, table_no, kind, note, total, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(cid, mx.n, f.customer, f.phone, f.table_no, f.kind, f.note, k.total, 'staff').run();
      const oid = r.meta ? r.meta.last_row_id : undefined;
      for (const it of k.items) await db.prepare('INSERT INTO order_items (order_id, name, qty, price) VALUES (?, ?, ?, ?)').bind(oid, it.name, it.qty, it.price).run();
      await log(db, cid, 'order added', 'Order #' + mx.n, null, { items: k.items });
      return J({ id: oid, number: mx.n }, 201);
    }
    if (b2 && /^\d+$/.test(b2)) {
      const row = await db.prepare('SELECT * FROM orders WHERE id = ? AND client_id = ?').bind(+b2, cid).first();
      if (!row) return bad('Not found', 404);
      if (method === 'PUT') {
        const k = checkOrderPatch(await body(request));
        await update(db, 'orders', row.id, cid, k.v);
        await log(db, cid, 'order changed', 'Order #' + row.number, pick(row, k.v), k.v);
        return J({ ok: true });
      }
      if (method === 'DELETE') {
        await db.prepare('DELETE FROM order_items WHERE order_id = ?').bind(row.id).run();
        await db.prepare('DELETE FROM orders WHERE id = ? AND client_id = ?').bind(row.id, cid).run();
        await log(db, cid, 'order cancelled', 'Order #' + row.number, row, null);
        return J({ ok: true });
      }
    }
  }

  // bookings: tables and appointments
  if (a === 'bookings') {
    if (!b2 && method === 'GET') {
      const date = url.searchParams.get('date');
      const r = date && isDate(date)
        ? await db.prepare('SELECT * FROM bookings WHERE client_id = ? AND date = ? ORDER BY time').bind(cid, date).all()
        : await db.prepare('SELECT * FROM bookings WHERE client_id = ? ORDER BY date, time').bind(cid).all();
      return J({ bookings: r.results, today: today(who.tz_hours) });
    }
    if (!b2 && method === 'POST') {
      const k = checkBooking(await body(request), false);
      if (k.error) return bad(k.error);
      const f = Object.assign({ phone: null, party: null, note: null }, k.v);
      const r = await db.prepare('INSERT INTO bookings (client_id, name, phone, party, date, time, note, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(cid, f.name, f.phone, f.party, f.date, f.time, f.note, 'staff').run();
      await log(db, cid, 'booking added', f.name, null, f);
      return J({ id: r.meta ? r.meta.last_row_id : undefined }, 201);
    }
    if (b2 && /^\d+$/.test(b2)) {
      const row = await db.prepare('SELECT * FROM bookings WHERE id = ? AND client_id = ?').bind(+b2, cid).first();
      if (!row) return bad('Not found', 404);
      if (method === 'PUT') {
        const k = checkBooking(await body(request), true);
        if (k.error) return bad(k.error);
        await update(db, 'bookings', row.id, cid, k.v);
        await log(db, cid, 'booking changed', row.name, pick(row, k.v), k.v);
        return J({ ok: true });
      }
      if (method === 'DELETE') {
        await db.prepare('DELETE FROM bookings WHERE id = ? AND client_id = ?').bind(row.id, cid).run();
        await log(db, cid, 'booking cancelled', row.name, row, null);
        return J({ ok: true });
      }
    }
  }
  return bad('Not found', 404);
}
function pick(row, v) { const o = {}; for (const k of Object.keys(v)) o[k] = row[k]; return o; }
