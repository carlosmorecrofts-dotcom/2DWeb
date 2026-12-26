// Runs the real API (functions/api/_app.js) against a real SQLite database (node:sqlite),
// shaped like Cloudflare D1. No network, no account, no keys.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle } from '../functions/api/_app.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL:', m); } };

function d1() {
  const s = new DatabaseSync(':memory:');
  s.exec(fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8'));
  return { prepare(sql) {
    const st = s.prepare(sql);
    const mk = (args) => ({
      first: async () => st.get(...args) || null,
      all: async () => ({ results: st.all(...args) }),
      run: async () => { const r = st.run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } }; },
    });
    return { bind: (...args) => mk(args), ...mk([]) };
  } };
}
const env = { DB: d1(), ADMIN_SECRET: 'master-secret-for-tests' };
// The Djinja-C accounts, played: what djinja-c.com says about a sign-in. null: that sign-in is over. 'down': no answer.
const ACC = {}, STUDIO = { '2dweb': { plan: 'studio', until: '2099-12-31' } };
let asked = 0;
env.accountMe = async (t) => { asked++; if (ACC[t] === 'down') throw new Error('no answer'); return ACC[t] || null; };
const signedIn = (name, email, apps) => { const t = 'dj_' + name.padEnd(40, 'x'); ACC[t] = { email, apps: apps || {} }; return t; };
const later = (when) => env.DB.prepare("UPDATE sessions SET expires = datetime('now', ?)").bind(when).run();
const call = async (method, p, { body, token, master, ip } = {}) => {
  const h = { 'content-type': 'application/json' };
  if (token) h.authorization = 'Bearer ' + token;
  if (master) h['x-admin-secret'] = 'master-secret-for-tests';
  if (ip) h['cf-connecting-ip'] = ip;
  const r = await handle(new Request('https://x.test/api/' + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: r.status, j: await r.json().catch(() => ({})), headers: r.headers };
};

// ---- master: Carlos prepares a site, its owner opens it with their Djinja-C account
ok((await call('POST', 'master/clients', { body: { slug: 'take', name: 'TAKE' } })).status === 401, 'master needs the secret');
ok((await call('POST', 'master/clients', { master: true, body: { slug: 'Bad Name', name: 'x' } })).status === 400, 'slug rules');
const a = await call('POST', 'master/clients', { master: true, body: { slug: 'take', name: 'TAKE Canggu', email: 'Take@Example.com', tz_hours: 8 } });
ok(a.status === 201 && a.j.slug === 'take' && a.j.email === 'take@example.com' && !a.j.password, 'client A prepared: a site for an email, no password');
ok((await call('POST', 'master/clients', { master: true, body: { slug: 'take', name: 'again', email: 'again@example.com' } })).status === 409, 'duplicate site refused');
ok((await call('POST', 'master/clients', { master: true, body: { slug: 'shop', name: 'Other Shop', email: 'shop@example.com' } })).status === 201, 'client B prepared');
ok((await call('POST', 'master/clients', { master: true, body: { slug: 'noemail', name: 'No Email' } })).status === 400, 'a client needs an email');
ok((await call('POST', 'master/clients', { master: true, body: { slug: 'badmail', name: 'Bad', email: 'not-an-email' } })).status === 400, 'a bad email is refused');
ok((await call('POST', 'master/clients', { master: true, body: { slug: 'second', name: 'Second', email: 'TAKE@example.com' } })).status === 409, 'one email, one site (any capital letters)');
ok((await call('GET', 'master/clients', { master: true })).j.clients.length === 2 && (await call('GET', 'master/clients')).status === 401, 'the list of sites, for the secret only');

// ---- who is asking: the Djinja-C sign-in, and nothing else
const none = await call('GET', 'items');
ok(none.status === 401 && none.j.need === 'signin', 'no sign-in, no access, and the app is told to ask for one');
ok((await call('GET', 'items', { token: 'f'.repeat(64) })).status === 401 && (await call('GET', 'items', { token: 'dj_short' })).status === 401 && asked === 0, 'something that is no Djinja-C sign-in is refused without asking djinja-c.com');
ok((await call('GET', 'items', { token: 'dj_' + 'f'.repeat(40) })).j.need === 'signin' && asked === 1, 'a sign-in djinja-c.com does not know is refused');
const TA = signedIn('take', 'TAKE@Example.com', STUDIO), TB = signedIn('shop', 'shop@example.com', STUDIO);
const me = await call('GET', 'me', { token: TA });
ok(me.status === 200 && me.j.slug === 'take' && me.j.email === 'take@example.com' && me.j.subscribed === true, 'the owner of the prepared site opens it, whatever the capital letters');
ok((await call('GET', 'me', { token: TB })).j.slug === 'shop', 'the other owner gets the other site');
const n0 = asked;
for (let i = 0; i < 4; i++) await call('GET', 'items', { token: TA });
ok(asked === n0, 'the answer is kept ten minutes: djinja-c.com is not asked at every click');
ok(!JSON.stringify(await env.DB.prepare('SELECT * FROM sessions').all()).includes('dj_'), 'no sign-in is stored in clear');
await later('+13 days');
ok((await call('GET', 'items', { token: TA })).status === 200 && asked === n0 + 1, 'after that it is asked again');
await later('+13 days'); const answer = ACC[TA]; ACC[TA] = 'down';
ok((await call('GET', 'items', { token: TA })).status === 200, 'djinja-c.com cannot be reached: a known member goes on working');
await later('-1 minute');
const dead = await call('GET', 'items', { token: TA });
ok(dead.status === 503 && !dead.j.need, '...for 14 days. Then it says so, and does not send anybody to the sign-in for it');
ACC[TA] = answer;
ok((await call('GET', 'items', { token: TA })).status === 200, 'and it is all there again when djinja-c.com answers');
const phone = signedIn('take-phone', 'take@example.com', STUDIO);
ok((await call('GET', 'me', { token: phone })).j.slug === 'take', 'the same account on a second device opens the same site');
ACC[phone] = null; await later('+13 days');
ok((await call('GET', 'items', { token: phone })).j.need === 'signin' && (await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first()).n === 2, 'a sign-in ended in the members area is over here too, and forgotten');
for (const p of ['login', 'signup', 'forgot', 'reset', 'password', 'sso', 'logout']) ok((await call('POST', p, { token: TA, body: { email: 'take@example.com', password: 'a-good-password' } })).status === 404, 'the old password door is gone: ' + p);

// ---- the first visit: the plan is there, the business name makes the site
const TC = signedIn('cafe', 'Owner@Cafe.com', STUDIO), TD = signedIn('cafe-two', 'other@cafe.com', STUDIO);
const first = await call('GET', 'me', { token: TC });
ok(first.status === 200 && !first.j.slug && first.j.subscribed === true && first.j.email === 'owner@cafe.com', 'a new member is let in and has no site yet');
ok((await call('GET', 'items', { token: TC })).status === 409 && (await call('PUT', 'me', { token: TC, body: { name: ' ' } })).status === 400, 'nothing works before the business has a name');
const made = await call('PUT', 'me', { token: TC, body: { name: 'Café Été Bali', tz_hours: 8 } });
ok(made.status === 201 && made.j.slug === 'cafe-ete-bali' && made.j.name === 'Café Été Bali' && made.j.subscribed === true, 'the name makes the site, and its short name');
ok((await call('GET', 'items', { token: TC })).j.items.length === 0, 'it starts empty');
ok((await call('PUT', 'me', { token: TD, body: { name: 'Café Été Bali', tz_hours: 99 } })).j.slug === 'cafe-ete-bali-2', 'a taken short name gets a number');
const tz = async (slug) => (await env.DB.prepare('SELECT tz_hours FROM clients WHERE slug = ?').bind(slug).first()).tz_hours;
ok((await tz('cafe-ete-bali')) === 8 && (await tz('cafe-ete-bali-2')) === 0, 'the time zone comes with it, and a senseless one does not');
const named = await call('PUT', 'me', { token: TC, body: { name: 'Été Coffee' } });
ok(named.status === 200 && named.j.slug === 'cafe-ete-bali' && (await call('GET', 'public/cafe-ete-bali')).j.client === 'Été Coffee' && (await tz('cafe-ete-bali')) === 8, 'the name can change later: the website shows it, its address and time zone stay');
ok((await call('GET', 'history', { token: TC })).j.changes[0].what === 'name changed', '...and the history says so');
ok((await call('GET', 'me', { token: signedIn('cafe-again', 'owner@cafe.com', STUDIO) })).j.slug === 'cafe-ete-bali', 'signing in again opens the same site, not a second one');

// ---- without the plan
const TE = signedIn('free', 'free@example.com');
const free = await call('GET', 'me', { token: TE });
ok(free.status === 402 && free.j.need === 'pay' && free.j.email === 'free@example.com', 'an account without the plan is told what is missing');
ok((await call('PUT', 'me', { token: TE, body: { name: 'Free Shop' } })).status === 402 && (await env.DB.prepare("SELECT 1 AS x FROM clients WHERE email = 'free@example.com'").first()) === null, '...and makes no site');
ACC[TE].apps = STUDIO;
ok((await call('PUT', 'me', { token: TE, body: { name: 'Free Shop' } })).status === 201, 'the plan is paid: it opens at the next click, without signing in again');
await call('POST', 'items', { token: TE, body: { name: 'Bread' } });
ACC[TE].apps = {}; await later('+13 days');
const ended = await call('GET', 'me', { token: TE });
ok(ended.status === 200 && ended.j.slug === 'free-shop' && ended.j.subscribed === false && (await call('GET', 'items', { token: TE })).j.items.length === 1, 'the plan ended: everything they made can still be read');
const no = await call('POST', 'items', { token: TE, body: { name: 'Cake' } });
ok(no.status === 402 && no.j.need === 'pay' && (await call('PUT', 'me', { token: TE, body: { name: 'x' } })).status === 402, '...and nothing can be changed');
ACC[TE].apps = STUDIO;
ok((await call('POST', 'items', { token: TE, body: { name: 'Cake' } })).status === 201, 'paid again: it goes on where it stopped');
await env.DB.prepare("UPDATE clients SET paid_until = '2020-01-01' WHERE email = 'free@example.com'").run(); ACC[TE] = 'down';
ok((await call('POST', 'items', { token: TE, body: { name: 'x' } })).status === 402, 'a plan whose last day is over stops changes, also when djinja-c.com does not answer');
await env.DB.prepare("UPDATE clients SET active = 0 WHERE email = 'free@example.com'").run(); ACC[TE] = { email: 'free@example.com', apps: STUDIO };
ok((await call('GET', 'items', { token: TE })).status === 403 && (await call('GET', 'public/free-shop')).status === 404, 'a site that was switched off opens for nobody');

// ---- products
const bad1 = await call('POST', 'items', { token: TA, body: { name: '' } });
ok(bad1.status === 400, 'name required');
ok((await call('POST', 'items', { token: TA, body: { name: 'X', price: -5 } })).status === 400, 'negative price refused');
ok((await call('POST', 'items', { token: TA, body: { name: 'X', img: 'javascript:alert(1)' } })).status === 400, 'script link refused as a photo');
const i1 = await call('POST', 'items', { token: TA, body: { name: 'Nasi Goreng', price: 20000, cat: 'Local food', desc: 'Rice and egg' } });
ok(i1.status === 201 && i1.j.ref === 'nasi-goreng', 'item created with a clean id');
const i2 = await call('POST', 'items', { token: TA, body: { name: 'Nasi Goreng', price: 25000 } });
ok(i2.status === 201 && i2.j.ref !== 'nasi-goreng', 'same name gets its own id');
ok((await call('PUT', 'items/' + i1.j.id, { token: TA, body: { price: 22000 } })).status === 200, 'price change');
const list = (await call('GET', 'items', { token: TA })).j.items;
ok(list.length === 2 && list[0].price === 22000 && list[0].name === 'Nasi Goreng', 'change kept, other fields untouched');
ok((await call('PUT', 'items/' + i1.j.id, { token: TA, body: { soldout: true } })).status === 200, 'mark sold out');

// ---- isolation: B can never see or touch A's data
ok((await call('GET', 'items', { token: TB })).j.items.length === 0, 'B sees none of A\'s products');
ok((await call('PUT', 'items/' + i1.j.id, { token: TB, body: { price: 1 } })).status === 404, 'B cannot edit A\'s product');
ok((await call('DELETE', 'items/' + i1.j.id, { token: TB })).status === 404, 'B cannot delete A\'s product');
ok((await call('GET', 'items', { token: TA })).j.items[0].price === 22000, 'A\'s product untouched after B\'s attempts');

// ---- promotions and dates (client A is on UTC+8)
const day = (n) => new Date(Date.now() + 8 * 3600e3 + n * 864e5).toISOString().slice(0, 10);
ok((await call('POST', 'promos', { token: TA, body: { title: 'x', discount_pct: 150 } })).status === 400, 'discount over 100 refused');
ok((await call('POST', 'promos', { token: TA, body: { title: 'x', starts: '2026-12-10', ends: '2026-12-01' } })).status === 400, 'end before start refused');
ok((await call('POST', 'promos', { token: TA, body: { title: 'x', starts: 'tomorrow' } })).status === 400, 'bad date refused');
await call('POST', 'promos', { token: TA, body: { title: 'Live now', discount_pct: 10, code: 'HELLO', starts: day(-1), ends: day(2) } });
await call('POST', 'promos', { token: TA, body: { title: 'Last day today', ends: day(0) } });
await call('POST', 'promos', { token: TA, body: { title: 'Starts later', starts: day(3) } });
await call('POST', 'promos', { token: TA, body: { title: 'Already ended', ends: day(-1) } });
const off = await call('POST', 'promos', { token: TA, body: { title: 'Turned off' } });
await call('PUT', 'promos/' + off.j.id, { token: TA, body: { active: 0 } });
ok((await call('PUT', 'promos/' + off.j.id, { token: TB, body: { active: 1 } })).status === 404, 'B cannot touch A\'s promotion');

// ---- the public feed the website reads
const pub = await call('GET', 'public/take');
const titles = pub.j.promos.map((p) => p.title).sort();
ok(JSON.stringify(titles) === JSON.stringify(['Last day today', 'Live now']), 'public feed: only promotions live today (' + titles + ')');
ok(pub.j.items.length === 2 && pub.j.items[0].soldout === 1, 'public feed has the items and the sold-out flag');
ok(!JSON.stringify(pub.j).includes('pw_') && !JSON.stringify(pub.j).includes('client_id'), 'public feed leaks no internals');
ok(pub.headers.get('access-control-allow-origin') === '*', 'public feed can be read from the client\'s website');
await call('PUT', 'items/' + i2.j.id, { token: TA, body: { active: false } });
ok((await call('GET', 'public/take')).j.items.length === 1, 'hidden product leaves the public feed');
ok((await call('GET', 'public/shop')).j.items.length === 0, 'B\'s feed has none of A\'s');
ok((await call('GET', 'public/ghost')).status === 404, 'unknown site is a 404');
ok((await call('POST', 'public/take')).status !== 200, 'the public feed is read-only');

// ---- orders: the kitchen and the till
ok((await call('POST', 'orders', { token: TA, body: { customer: 'x' } })).status === 400, 'an order needs at least one item');
ok((await call('POST', 'orders', { token: TA, body: { items: [{ name: '' }] } })).status === 400, 'an item with no name does not count');
const o1 = await call('POST', 'orders', { token: TA, body: { customer: 'Wayan', table_no: '4', items: [{ name: 'Nasi Goreng', qty: 2, price: 20000 }, { name: 'Es Teh', qty: 1, price: 5000 }] } });
ok(o1.status === 201 && o1.j.number === 1, 'first order for this client is #1');
const o2 = await call('POST', 'orders', { token: TA, body: { kind: 'takeaway', items: [{ name: 'Tea' }] } });
ok(o2.j.number === 2, 'order numbers count up per client');
const olist = (await call('GET', 'orders', { token: TA })).j.orders;
ok(olist.length === 2 && olist[0].id === o2.j.id, 'orders list, newest first');
ok(olist[1].items.length === 2 && olist[1].total === 45000 && olist[1].status === 'new' && olist[1].pay_status === 'unpaid', 'the order carries its items and total, starts new and unpaid');
ok(olist[1].kind === 'dine_in', 'an order type that was not sent defaults to dine in');
ok((await call('POST', 'orders', { token: TB, body: { items: [{ name: 'x' }] } })).status === 201, 'B has its own order numbers');
ok((await call('GET', 'orders', { token: TB })).j.orders[0].number === 1, 'B starts at #1 too: numbers are per client');
ok((await call('PUT', 'orders/' + o1.j.id, { token: TB, body: { status: 'served' } })).status === 404, 'B cannot touch A\'s order');
ok((await call('PUT', 'orders/' + o1.j.id, { token: TA, body: { status: 'preparing' } })).status === 200, 'A moves the order to preparing');
ok((await call('PUT', 'orders/' + o1.j.id, { token: TA, body: { status: 'not-a-status' } })).status === 200, 'an unknown status is quietly ignored, not an error');
ok((await call('GET', 'orders', { token: TA })).j.orders.find((o) => o.id === o1.j.id).status === 'preparing', 'the status stuck; the bad one did not');
ok((await call('PUT', 'orders/' + o1.j.id, { token: TA, body: { pay_status: 'paid', pay_method: 'cash' } })).status === 200, 'mark paid');
ok((await call('GET', 'orders', { token: TA })).j.orders.find((o) => o.id === o1.j.id).pay_method === 'cash', 'the payment method is kept');
ok((await call('GET', 'orders?status=preparing', { token: TA })).j.orders.length === 1, 'filtering by status: the one order in preparing');
ok((await call('GET', 'orders?status=new', { token: TA })).j.orders.length === 1, 'the other order is still new');
ok((await call('GET', 'orders?status=served', { token: TA })).j.orders.length === 0, 'no order has been served yet');
await call('PUT', 'items/' + i1.j.id, { token: TA, body: { price: 999999 } });
ok((await call('GET', 'orders', { token: TA })).j.orders.find((o) => o.id === o1.j.id).total === 45000, 'a later price change never rewrites an old order\'s total');
ok((await call('DELETE', 'orders/' + o2.j.id, { token: TA })).status === 200, 'cancel (delete) an order');
ok((await call('GET', 'orders', { token: TA })).j.orders.length === 1, 'the cancelled order is gone from the list');

// ---- a guest places an order from the client's own website, no sign-in
ok((await call('POST', 'public/take/order', { body: { items: [{ name: 'Nasi Goreng', qty: 1, price: 20000 }] }, ip: '50.0.0.1' })).status === 201, 'a guest can place an order');
const afterGuestOrder = (await call('GET', 'orders', { token: TA })).j.orders;
ok(afterGuestOrder.length === 2 && afterGuestOrder[0].source === 'website', 'the guest order lands in the owner\'s list, marked as from the website');
ok((await call('POST', 'public/ghost/order', { body: { items: [{ name: 'x' }] }, ip: '50.0.0.2' })).status === 404, 'a guest cannot order from an unknown site');
for (let i = 0; i < 10; i++) await call('POST', 'public/take/order', { body: { items: [{ name: 'x' }] }, ip: '50.0.0.9' });
ok((await call('POST', 'public/take/order', { body: { items: [{ name: 'x' }] }, ip: '50.0.0.9' })).status === 429, 'one address cannot flood a kitchen with orders');
ok((await call('POST', 'public/take/order', { body: { items: [{ name: 'x' }] }, ip: '50.0.0.3' })).status === 201, 'the limit is per address, not per site');

// ---- bookings: tables and appointments
ok((await call('POST', 'bookings', { token: TA, body: { date: '2026-12-10', time: '19:00' } })).status === 400, 'a booking needs a name');
ok((await call('POST', 'bookings', { token: TA, body: { name: 'Wayan', date: 'soon', time: '19:00' } })).status === 400, 'a bad date is refused');
ok((await call('POST', 'bookings', { token: TA, body: { name: 'Wayan', date: '2026-12-10', time: '25:99' } })).status === 400, 'a bad time is refused');
const bk1 = await call('POST', 'bookings', { token: TA, body: { name: 'Wayan', phone: '0811', party: 4, date: '2026-12-10', time: '19:30' } });
ok(bk1.status === 201, 'booking created');
ok((await call('PUT', 'bookings/' + bk1.j.id, { token: TB, body: { status: 'confirmed' } })).status === 404, 'B cannot touch A\'s booking');
ok((await call('PUT', 'bookings/' + bk1.j.id, { token: TA, body: { status: 'confirmed' } })).status === 200, 'A confirms it');
ok((await call('GET', 'bookings?date=2026-12-10', { token: TA })).j.bookings.length === 1, 'filter bookings by date');
ok((await call('GET', 'bookings?date=2026-12-11', { token: TA })).j.bookings.length === 0, 'a different date has none');
ok((await call('PUT', 'bookings/' + bk1.j.id, { token: TA, body: { status: 'seated' } })).status === 200, 'seat the table');
ok((await call('DELETE', 'bookings/' + bk1.j.id, { token: TA })).status === 200, 'delete a booking');
ok((await call('GET', 'bookings', { token: TA })).j.bookings.length === 0, 'it is gone');
ok((await call('POST', 'public/take/booking', { body: { name: 'A guest', date: '2026-12-24', time: '20:00' }, ip: '51.0.0.1' })).status === 201, 'a guest can ask for a booking, no sign-in');
ok((await call('GET', 'bookings', { token: TA })).j.bookings[0].source === 'website', 'the guest booking is marked as from the website');
for (let i = 0; i < 10; i++) await call('POST', 'public/take/booking', { body: { name: 'x', date: '2026-12-24', time: '20:00' }, ip: '52.0.0.9' });
ok((await call('POST', 'public/take/booking', { body: { name: 'x', date: '2026-12-24', time: '20:00' }, ip: '52.0.0.9' })).status === 429, 'one address cannot flood the booking list either');

// ---- import, history
ok((await call('POST', 'master/clients/take/import', { master: true, body: { items: [{ id: 'tea', name: 'Tea', price: 5000, cat: 'Drinks' }, { id: 'nasi-goreng', name: 'dup' }] } })).j.imported === 2, 'import runs');
ok((await call('GET', 'items', { token: TA })).j.items.filter((x) => x.ref === 'nasi-goreng').length === 1, 'import never overwrites an existing product');
const h = (await call('GET', 'history', { token: TA })).j.changes;
ok(h.some((c) => c.what === 'item changed' && JSON.parse(c.before).price === 20000 && JSON.parse(c.after).price === 22000), 'history records before and after');
const hb = (await call('GET', 'history', { token: TB })).j.changes;
ok(hb.length === 1 && hb[0].what === 'order added' && !hb.some((c) => c.what === 'item changed'), 'B\'s history holds only B\'s own one order, none of A\'s changes');
ok((await call('DELETE', 'items/' + i1.j.id, { token: TA })).status === 200 && !(await call('GET', 'items', { token: TA })).j.items.some((x) => x.id === i1.j.id), 'delete works');

// ---- the app itself: installable, on-brand, calm
const site = (f) => fs.readFileSync(path.join(ROOT, 'site', f), 'utf8');
const man = JSON.parse(site('manifest.webmanifest'));
ok(man.display === 'standalone' && man.start_url && man.scope && man.name && man.short_name, 'manifest is installable');
ok(man.icons.some((i) => i.sizes === '512x512' && /png/.test(i.type)) && man.icons.some((i) => i.sizes === '256x256' || i.sizes === '192x192'), 'manifest has the 512 and a smaller icon');
ok(man.icons.every((i) => fs.existsSync(path.join(ROOT, 'site', i.src))), 'every manifest icon file exists');
const html = site('index.html'), sw = site('sw.js'), shared = site('assets/djinja-app.js'), code = html.split('<script src="./i18n.js"></script>')[1];
ok(/manifest\.webmanifest/.test(html) && /serviceWorker/.test(html), 'page links the manifest and registers the worker');
ok(shared.includes('beforeinstallprompt') && shared.includes("'Install this app'"), 'an Install button, in the menu');
ok(/indexOf\('\/api\/'\)/.test(sw), 'service worker never caches the API');
ok(sw.includes('/^dw-shell-/.test(k) && k !== VERSION'), 'the worker removes only its own old copies');
ok([...sw.matchAll(/'\.\/([^']+)'/g)].every((m) => fs.existsSync(path.join(ROOT, 'site', m[1]))), 'every file the worker keeps exists');
ok(/assets\/djinja-visuals\.css\?v=\w+/.test(html) && /assets\/djinja-app\.js\?v=\w+/.test(html) && html.includes('<body class="dj dj-app"'), 'the shared look, bar, menu and sign-in of every Djinja-C app');
ok(/<html lang="en" data-dj-gate>/.test(html) && /app: '2dweb'[\s\S]{0,120}gate: 'plan'/.test(html), 'the app opens for a plan that has it');
ok(!/password|<input[^>]+type="?email/i.test(html), 'no password and no sign-in form of its own');
ok(html.includes("authorization: 'Bearer ' + token") && html.includes('DjinjaApp.need(j.need, j)') && /function change\([^)]*\) \{ if \(allowed\(\)\)/.test(html), 'the sign-in goes with every call, and what is missing is shown');
ok(/function changed\(c\)/.test(html) && html.includes('changed(c).concat('), 'the history shows the old and the new value, as the website says');
ok(!/@keyframes|animation\s*:|infinite/i.test(html), 'the page itself has no animation (nothing pulses)');
ok(!/[\u2013\u2014]/.test(html + site('manifest.webmanifest')), 'no long dashes in what people read');
ok(!/<img[^>]+src="http/.test(html) && !/src="https?:/.test(html), 'no third-party scripts or images');

// ---- languages: every word the page shows exists in every language
{
  const src = site('i18n.js');
  const g = {}; new Function('window', 'localStorage', 'navigator', 'document', src)(g, { getItem: () => null, setItem() {} }, { languages: ['en'] }, {});
  const I = g.I18N, D = I._dict;
  const codes = I.langs.map((l) => l[0]);
  ok(['en', 'zh', 'fr', 'de', 'id', 'it', 'ja', 'pt', 'ru', 'ko', 'es'].every((c) => codes.includes(c)) && codes.length === 11, 'the 11 languages of the picker');
  // the words of the shared bar: it has them itself in five languages and asks this dictionary for the others
  const bar = [...shared.split('WORDS = {')[1].split('\n  };')[0].matchAll(/^\s+'((?:[^'\\]|\\.)*)': \[/gm)].map((m) => m[1].replace(/\\'/g, "'")), own = ['pt', 'es', 'fr', 'de', 'it'];
  ok(bar.length > 30 && bar.every((k) => codes.every((c) => c === 'en' || own.includes(c) || D[c][k])), 'the shared bar speaks all eleven: ' + codes.filter((c) => c !== 'en' && !own.includes(c)).map((c) => c + ' lacks ' + bar.filter((k) => !D[c][k]).join(', ')).filter((x) => !x.endsWith('lacks ')));
  const keys = new Set();
  // every word given to t(), and every other word or sentence written in the page's code
  for (const m of code.matchAll(/\bt\('((?:[^'\\]|\\.)+)'/g)) keys.add(m[1].replace(/\\'/g, "'"));
  for (const m of code.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)) if (/^(\+ )?[A-Z][a-z]/.test(m[1]) && !/^(Bearer |No internet$|See the plans$|Try again$|Apps$|All apps$)/.test(m[1])) keys.add(m[1]);
  for (const k of ['No internet', 'See the plans', 'Try again', 'Apps', 'All apps']) ok(bar.includes(k), 'a word of the shared bar: ' + k);
  // what the server can say to a business owner, and what it writes in the history
  const api = fs.readFileSync(path.join(ROOT, 'functions', 'api', '_app.js'), 'utf8'), [before, rest] = api.split('// ---- master (Carlos)'), after = rest.split('// ---- everything below is for')[1];
  for (const m of (before + after).matchAll(/(?:bad\(|error: |log\(db, (?:cid|cl\.id), )'([^']+)'/g)) if (!/^(Unknown site|Too many)/.test(m[1])) keys.add(m[1]);
  ok(keys.size > 130 && ['item added', 'order cancelled', 'booking changed', 'name changed', 'Please sign in', 'New order', 'Sold out right now', 'Party size'].every((k) => keys.has(k)), 'the words are found (' + keys.size + ')');
  const missing = [];
  for (const c of codes.filter((c) => c !== 'en')) for (const k of keys) if (!D[c] || !D[c][k]) missing.push(c + ': ' + k);
  ok(missing.length === 0, 'every word is translated in every language' + (missing.length ? '\n  ' + missing.slice(0, 15).join('\n  ') : ''));
  ok(codes.every((c) => I._tabs[c] && I._tabs[c].length === 6 && I._tabs[c].every(Boolean)), 'the six toolbar words exist in every language');
  const unused = Object.keys(D.pt).filter((k) => !keys.has(k) && !/^(Start|End) date must look like/.test(k) && k !== 'Change your products, prices and promotions yourself. Your website updates by itself.');
  ok(unused.length === 0, 'no word is kept that nothing uses' + (unused.length ? ': ' + unused.join(' | ') : ''));
  ok(!/[\u2013\u2014]/.test(src), 'no long dashes in the translations');
  const holes = [];
  for (const c of Object.keys(D)) for (const k of Object.keys(D[c])) { const want = (k.match(/\{\w+\}/g) || []).sort().join(); if ((D[c][k].match(/\{\w+\}/g) || []).sort().join() !== want) holes.push(c + ': ' + k); }
  ok(holes.length === 0, 'every translation keeps its {placeholders}' + (holes.length ? ' ' + holes.join(', ') : ''));
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
