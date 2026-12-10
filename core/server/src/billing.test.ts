// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { startMockClaude, text } from './testing/mockClaude.ts';

// Simuliertes Stripe: merkt sich die Anfragen
const stripeCalls: { path: string; body: URLSearchParams }[] = [];
const stripe = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    stripeCalls.push({ path: req.url ?? '', body: new URLSearchParams(raw) });
    if (req.url === '/v1/balance') { res.end('{"object":"balance"}'); return; }
    if (req.url === '/v1/checkout/sessions') { res.end(JSON.stringify({ url: 'https://checkout.stripe.test/c/pay_123' })); return; }
    if (req.url === '/v1/billing_portal/sessions') { res.end(JSON.stringify({ url: 'https://billing.stripe.test/p/session' })); return; }
    res.statusCode = 404; res.end('{"error":{"message":"nicht gefunden"}}');
  });
});
await new Promise<void>((r) => stripe.listen(0, r));
const claude = await startMockClaude(() => text('Antwort von Haiku'));

process.env.STELLA_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'stella-billing-'));
process.env.STELLA_SECRET = 'test-secret-1234567890';
process.env.STELLA_ALLOW_REGISTRATION = 'true';
process.env.STRIPE_BASE_URL = `http://127.0.0.1:${(stripe.address() as AddressInfo).port}`;
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key-123456';
process.env.ANTHROPIC_BASE_URL = claude.url;
process.env.STELLA_CLAUDE_RETRY_MS = '5';

const { config } = await import('./config.ts');
const { register, HttpError, requireUser } = await import('./auth.ts');
const { db, getUser, updateUserSettings } = await import('./db.ts');
const { setKey, testKey } = await import('./keys.ts');
const { setMailTransportFactory } = await import('./mailer.ts');
const billing = await import('./billing.ts');
const { handleChat } = await import('./assistant.ts');
const { resolveTier } = await import('./router.ts');
const { recordCost } = await import('./costs.ts');
const { effectivePlan, netMonthlyCents, PLANS, usageComparison, weeklyBudgetMicroUsd, WEEKS_PER_MONTH } = await import('@stella/shared');

const sent: { to: string; subject: string; text: string }[] = [];
setMailTransportFactory(() => ({ sendMail: async (m: { to: string; subject: string; text: string }) => { sent.push(m); return {} as never; } }));
setKey('smtp', { host: 'smtp.example.com', port: 465, user: 'noreply@evolsior.com', pass: 'x', from: 'Stella <noreply@evolsior.com>' });
const WEBHOOK_SECRET = 'whsec_test_secret_1234567890';
setKey('stripe', { secretKey: 'sk_test_abcdefghijklmnop', webhookSecret: WEBHOOK_SECRET });
config.defaultPlan = 'free'; // diese Tests prüfen die Limits des Free-Abos

const owner = register('Owner', 'owner@example.com', 'supergeheim', 'Europe/Vienna').user; // erstes Konto = Owner (Max)
const mk = (name: string) => {
  const { user } = register(name, `${name.toLowerCase()}@example.com`, 'supergeheim', 'Europe/Vienna');
  updateUserSettings(user.id, { locale: 'de' });
  return () => getUser(user.id)!;
};

const app = Fastify();
app.setErrorHandler((err: Error, _req, reply) => reply.code(err instanceof HttpError ? err.status : 500).send({ error: err.message }));
billing.registerBillingWebhook(app);
await app.register(async (api) => { api.addHook('preHandler', requireUser); billing.registerBillingRoutes(api); });
await app.ready();
after(async () => { await app.close(); stripe.close(); await claude.close(); });

/** Kosten fürs Budget buchen: Haiku-Ausgabe kostet 0,5 $ je Mio. Tokens → 2 Tokens je Mikro-Dollar */
const spend = (userId: string, microUsd: number, model = 'claude-haiku-5-5') => recordCost(model, { input: 0, output: Math.ceil(microUsd * 2) }, userId);
const budgetOf = (u: Parameters<typeof billing.budgetStatus>[0]) => billing.budgetStatus(u).budget;

test('Abos und Budgets: Free, Plus, Pro, Max – der Owner hat Max, Overrides gelten ohne Code-Änderung', () => {
  const mia = mk('Mia');
  assert.equal(billing.currentPlanId(mia()), 'free');
  assert.equal(billing.currentPlanId(owner), 'max', 'Owner (erstes Konto) hat Max');
  // Budget pro Woche = 50 % vom Netto (Jahresabo, nach 20 % USt. und Stripe) ÷ 4,43 – in Mikro-Dollar
  const plus = weeklyBudgetMicroUsd(PLANS.plus);
  assert.ok(Math.abs(plus - 656_600) < 2_000, `Plus ≈ 0,60 €/Woche (${plus})`);
  assert.ok(weeklyBudgetMicroUsd(PLANS.free) < plus / 9);
  // jedes bezahlte Abo bleibt im Plus: 100 % Nutzung kostet höchstens die Hälfte vom Netto
  for (const p of [PLANS.plus, PLANS.pro, PLANS.max]) {
    const spendEurCents = (weeklyBudgetMicroUsd(p) / 10_000) * 0.92 * WEEKS_PER_MONTH;
    assert.ok(spendEurCents <= netMonthlyCents(p) * 0.5 + 0.01, `${p.id}: Marge mindestens 50 %`);
  }
  assert.equal(PLANS.max.limits.mailboxes, 999);
  assert.deepEqual([PLANS.free, PLANS.plus, PLANS.pro, PLANS.max].map((p) => p.priceCents), [0, 800, 1500, 3500]);
  // Vergleich ohne Zahlen: Pro und Max gegen Plus (aufgerundet: Max ≈ 4,4 → 5×), Plus ohne Faktor
  assert.deepEqual(usageComparison(Object.values(PLANS)), { free: null, plus: null, pro: { base: 'plus', factor: 2 }, max: { base: 'plus', factor: 5 } });
  // hasFeature je Abo: Bildschirmzeit erst ab Plus
  assert.equal(billing.planAllows(mia(), 'screenTime'), false);
  billing.giftPlan(mia().id, 'plus', null);
  assert.equal(billing.planAllows(mia(), 'screenTime'), true);
  assert.equal(billing.maxMailboxes(mia()), 2);
  // Owner ändert das Budget ohne Deploy
  billing.setPlanOverrides({ plus: { weeklyBudgetMicroUsd: 1_000_000, bogus: 5 }, free: { weeklyBudgetMicroUsd: -3 } });
  assert.equal(budgetOf(mia()), 1_000_000);
  assert.equal(weeklyBudgetMicroUsd(billing.planFor('free')), weeklyBudgetMicroUsd(PLANS.free), 'Unsinn wird verworfen');
  billing.setPlanOverrides({});
  assert.equal(budgetOf(mia()), plus);
  assert.equal(effectivePlan('pro').limits.newsFavorites, true);
});

test('Woche beginnt Montag 00:00 in der Zeitzone der Nutzerin', () => {
  const u = { id: 'x', timeZone: 'Europe/Vienna' };
  assert.equal(billing.weekStartOf(u, new Date('2026-12-10T12:00:00Z')), '2026-12-07', 'Donnerstag → Montag davor');
  assert.equal(billing.weekStartOf(u, new Date('2026-12-13T23:30:00Z')), '2026-12-14', 'Sonntag 23:30 UTC ist in Wien schon Montag 00:30');
  assert.equal(billing.weekStartOf(u, new Date('2026-12-07T00:30:00Z')), '2026-12-07');
  assert.equal(billing.budgetStatus({ id: 'x', timeZone: 'Europe/Vienna' }, new Date('2026-12-10T12:00:00Z')).resetsAt, '2026-12-13T23:00:00.000Z');
});

test('Tageswechsel in der Zeitzone: gleicher Moment, zwei Zeitzonen, zwei Zähler', () => {
  const a = mk('Ost');
  const b = mk('West');
  db.prepare('UPDATE users SET time_zone = ? WHERE id = ?').run('Pacific/Kiritimati', a().id); // UTC+14
  db.prepare('UPDATE users SET time_zone = ? WHERE id = ?').run('Pacific/Pago_Pago', b().id);  // UTC-11
  billing.consumeQuota(a(), 'ai_message');
  billing.consumeQuota(b(), 'ai_message');
  const days = db.prepare("SELECT period FROM usage_counters WHERE user_id IN (?, ?) AND kind = 'ai_message' ORDER BY period").all(a().id, b().id) as { period: string }[];
  assert.equal(days.length, 2);
  assert.notEqual(days[0]!.period, days[1]!.period, 'verschiedene Kalendertage');
  // ein Zähler von gestern zählt heute nicht mehr
  db.prepare("UPDATE usage_counters SET period = '2020-01-01' WHERE user_id = ?").run(a().id);
  assert.equal(billing.usedCount(a(), 'ai_message'), 0);
  // Profi-Aufgaben zählen pro Monat
  billing.consumeQuota(b(), 'pro_task', 2);
  assert.equal(billing.usedCount(b(), 'pro_task'), 2);
  assert.match((db.prepare("SELECT period FROM usage_counters WHERE user_id = ? AND kind = 'pro_task'").get(b().id) as { period: string }).period, /^\d{4}-\d{2}$/);
});

test('Budget leer: freundlicher Hinweis ohne Zahlen, Kurznotizen gehen weiter, Upgrade-Hinweis nur einmal am Tag', async () => {
  const lena = mk('Lena');
  const r0 = await handleChat(lena(), 'Erzähl mir etwas Nettes', 'fr0');
  assert.equal(r0.messages.at(-1)!.text, 'Antwort von Haiku');
  spend(lena().id, budgetOf(lena()));
  assert.equal(billing.budgetStatus(lena()).weekPercent, 100);
  const over = await handleChat(lena(), 'Und noch eine freie Frage ohne Schlagwort', 'fr16');
  assert.match(over.messages.at(-1)!.text, /KI-Kontingent für diese Woche ist aufgebraucht/);
  assert.match(over.messages.at(-1)!.text, /Plus .* etwa 10× so viel Nutzung/, 'Hinweis auf das nächste Abo – ohne Nachrichten-Zahlen');
  const over2 = await handleChat(lena(), 'Noch eine freie Frage ohne Schlagwort', 'fr17');
  assert.match(over2.messages.at(-1)!.text, /diese Woche/);
  assert.ok(!/Plus/.test(over2.messages.at(-1)!.text), 'der Upgrade-Hinweis kommt höchstens einmal am Tag');
  // Kurznotizen gehen weiter und kosten nichts
  const before = billing.budgetStatus(lena()).weekSpent;
  const note = await handleChat(lena(), 'Mathe HÜ S. 45 Nr. 3 Freitag', 'fr18');
  assert.match(note.messages[0]!.text, /Notiert/);
  assert.equal(billing.budgetStatus(lena()).weekSpent, before);
  // Plus: größeres Budget, es geht wieder
  billing.giftPlan(lena().id, 'plus', 30);
  assert.equal((await handleChat(lena(), 'Eine weitere freie Frage ohne Schlagwort', 'fr19')).messages.at(-1)!.text, 'Antwort von Haiku');
  // Kund:innen sehen nur Prozent
  const usage = billing.usageOverview(lena());
  assert.deepEqual(Object.keys(usage).sort(), ['dailyLimitOn', 'dayLimited', 'dayPercent', 'proHomeworkOnly', 'resetsAt', 'weekLimited', 'weekPercent']);
});

test('Tagesbremse: höchstens ein Drittel der Woche an einem Tag', async () => {
  const ben = mk('Ben');
  billing.giftPlan(ben().id, 'plus', null);
  spend(ben().id, budgetOf(ben()) * 0.34);
  const s = billing.budgetStatus(ben());
  assert.equal(s.dayLimited, true);
  assert.equal(s.weekLimited, false);
  const r = await handleChat(ben(), 'Eine freie Frage ohne Schlagwort', 'day1');
  assert.match(r.messages.at(-1)!.text, /Für heute mache ich mit der KI Pause/);
  assert.equal(s.dayPercent, 100);
  // die Nutzerin kann das Tageslimit ausschalten – dann gilt nur die Woche
  updateUserSettings(ben().id, { dailyLimit: false });
  assert.equal(billing.budgetStatus(ben()).dayLimited, false);
  assert.equal((await handleChat(ben(), 'Noch eine freie Frage ohne Schlagwort', 'day2')).messages.at(-1)!.text, 'Antwort von Haiku');
  updateUserSettings(ben().id, { dailyLimit: true });
  // gestern verbraucht zählt nicht für heute
  db.prepare("UPDATE llm_cost SET day = '2020-01-01' WHERE user_id = ?").run(ben().id);
  assert.equal(billing.budgetStatus(ben()).dayLimited, false);
});

test('Hinweis bei 75 % – einmal pro Woche', async () => {
  billing.budgetSettings.dailyShare = 1; // ohne Tagesbremse, damit es auch an einem Montag klappt
  const ida = mk('Ida');
  billing.giftPlan(ida().id, 'plus', null);
  spend(ida().id, budgetOf(ida()) * 0.8);
  const r = await handleChat(ida(), 'Eine freie Frage ohne Schlagwort', 'w1');
  assert.match(r.messages.at(-1)!.text, /75 % deines KI-Kontingents/);
  const r2 = await handleChat(ida(), 'Noch eine freie Frage ohne Schlagwort', 'w2');
  assert.ok(!/75 %/.test(r2.messages.at(-1)!.text), 'nur einmal pro Woche');
  billing.budgetSettings.dailyShare = 1 / 3;
});

test('Gemini zählt im Budget zum Preis von Haiku (Überbrückung)', () => {
  const gus = mk('Gus');
  recordCost('gemini-3.8-flash', { input: 1000, output: 1000 }, gus().id);
  // Haiku: 1000 × 0,1 + 1000 × 0,5 = 600 Mikro-Dollar (Gemini kostet in llm_cost 9 000)
  assert.equal(billing.budgetStatus(gus()).weekSpent, 600);
});

test('Postfächer je Abo: Free 1, Plus 2', async () => {
  const mia = getUser((db.prepare("SELECT id FROM users WHERE email = 'mia@example.com'").get() as { id: string }).id)!;
  assert.equal(billing.maxMailboxes(mia), 2);
  const sub = billing.subscriptionOf(mia.id)!;
  assert.equal(sub.provider, 'gift');
});

test('Geschenkte Abos laufen ab', () => {
  const gast = mk('Gast');
  billing.giftPlan(gast().id, 'pro', 7);
  assert.equal(billing.currentPlanId(gast()), 'pro');
  assert.equal(billing.currentPlanId(gast(), Date.now() + 8 * 86_400_000), 'free', 'nach Ablauf wieder Free');
  billing.giftPlan(gast().id, 'max', null);
  assert.equal(billing.currentPlanId(gast(), Date.now() + 3650 * 86_400_000), 'max', 'ohne Ablauf bleibt es');
});

const signed = (body: object, secret = WEBHOOK_SECRET, t = Math.floor(Date.now() / 1000)) => {
  const raw = JSON.stringify(body);
  return { raw, header: `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}` };
};
const webhook = (body: object, opts: { secret?: string; t?: number } = {}) => {
  const { raw, header } = signed(body, opts.secret, opts.t);
  return app.inject({ method: 'POST', url: '/api/billing/webhook', headers: { 'content-type': 'application/json', 'stripe-signature': header }, payload: raw });
};

test('Checkout: Stripe-Sitzung mit Preis, Steuer und Nutzer; Jahresabo = 10 Monate; Portal braucht ein Abo', async () => {
  const kai = mk('Kai');
  const token = (await import('./auth.ts')).createSession(kai().id, 'test');
  const auth = { authorization: `Bearer ${token}` };
  const res = await app.inject({ method: 'POST', url: '/api/billing/checkout', headers: auth, payload: { plan: 'plus', interval: 'month' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().url, 'https://checkout.stripe.test/c/pay_123');
  const body = stripeCalls.filter((c) => c.path === '/v1/checkout/sessions').at(-1)!.body;
  assert.equal(body.get('mode'), 'subscription');
  assert.equal(body.get('client_reference_id'), kai().id);
  assert.equal(body.get('customer_email'), 'kai@example.com');
  assert.equal(body.get('line_items[0][price_data][currency]'), 'eur');
  assert.equal(body.get('line_items[0][price_data][unit_amount]'), '800');
  assert.equal(body.get('line_items[0][price_data][recurring][interval]'), 'month');
  assert.equal(body.get('automatic_tax[enabled]'), 'true', 'Stripe Tax');
  assert.equal(body.get('subscription_data[metadata][plan]'), 'plus');
  await app.inject({ method: 'POST', url: '/api/billing/checkout', headers: auth, payload: { plan: 'pro', interval: 'year' } });
  assert.equal(stripeCalls.filter((c) => c.path === '/v1/checkout/sessions').at(-1)!.body.get('line_items[0][price_data][unit_amount]'), '15000');
  assert.equal((await app.inject({ method: 'POST', url: '/api/billing/checkout', headers: auth, payload: { plan: 'gold' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/billing/portal', headers: auth })).statusCode, 404, 'ohne Abo kein Portal');
  assert.equal((await testKey('stripe')).ok, true);
});

test('Webhook: Signatur prüfen, Abo starten, ändern, kündigen – idempotent über die Ereignis-Id; Abo-Mail kommt', async () => {
  const joe = mk('Joe');
  const userId = joe().id;
  const checkout = { id: 'evt_1', type: 'checkout.session.completed', data: { object: { mode: 'subscription', client_reference_id: userId, customer: 'cus_1', subscription: 'sub_1', metadata: { user_id: userId, plan: 'plus' } } } };

  assert.equal((await webhook(checkout, { secret: 'whsec_falsch_falsch_falsch' })).statusCode, 401, 'falsche Signatur');
  assert.equal((await webhook(checkout, { t: Math.floor(Date.now() / 1000) - 3600 })).statusCode, 401, 'zu alt');
  assert.equal((await app.inject({ method: 'POST', url: '/api/billing/webhook', headers: { 'content-type': 'application/json' }, payload: '{}' })).statusCode, 401, 'ohne Signatur');
  assert.equal(billing.currentPlanId(joe()), 'free');

  const before = sent.length;
  const ok = await webhook(checkout);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(billing.currentPlanId(joe()), 'plus');
  assert.equal(billing.subscriptionOf(userId)!.customer, 'cus_1');
  assert.equal(sent.length, before + 1);
  assert.equal(sent.at(-1)!.subject, 'Dein Stella-Abo Plus ist aktiv');
  assert.equal((await webhook(checkout)).json().result, 'duplicate', 'dasselbe Ereignis wirkt nur einmal');
  assert.equal(sent.length, before + 1, 'keine zweite Mail');

  const period = Math.floor(Date.now() / 1000) + 30 * 86_400;
  // Wechsel auf Pro
  await webhook({ id: 'evt_2', type: 'customer.subscription.updated', data: { object: { id: 'sub_1', customer: 'cus_1', status: 'active', current_period_end: period, metadata: { user_id: userId, plan: 'pro' } } } });
  assert.equal(billing.currentPlanId(joe()), 'pro');
  assert.equal(sent.at(-1)!.subject, 'Dein Stella-Abo wurde auf Pro umgestellt');
  // Kündigung zum Periodenende: Pro bleibt bis dahin
  await webhook({ id: 'evt_3', type: 'customer.subscription.updated', data: { object: { id: 'sub_1', customer: 'cus_1', status: 'active', cancel_at_period_end: true, current_period_end: period, metadata: { user_id: userId, plan: 'pro' } } } });
  assert.equal(billing.currentPlanId(joe()), 'pro');
  assert.equal(billing.currentPlanId(joe(), Date.now() + 40 * 86_400_000), 'free', 'danach Free');
  assert.equal(sent.at(-1)!.subject, 'Dein Stella-Abo wurde gekündigt');
  // endgültig gelöscht
  await webhook({ id: 'evt_4', type: 'customer.subscription.deleted', data: { object: { id: 'sub_1', customer: 'cus_1', status: 'canceled', metadata: { user_id: userId, plan: 'pro' } } } });
  assert.equal(billing.currentPlanId(joe()), 'free');
  // Portal geht, solange eine Stripe-Kundennummer da ist
  const token = (await import('./auth.ts')).createSession(userId, 'test');
  const portal = await app.inject({ method: 'POST', url: '/api/billing/portal', headers: { authorization: `Bearer ${token}` } });
  assert.equal(portal.json().url, 'https://billing.stripe.test/p/session');
  // unbekanntes Ereignis wird quittiert
  assert.equal((await webhook({ id: 'evt_5', type: 'invoice.created', data: { object: {} } })).json().result, 'ignored');
});

test('Dashboard-Zahlen: Nutzer je Abo, MRR, Kosten je Nutzer, Marge, teuerste Nutzer', () => {
  recordCost('claude-haiku-5-5', { input: 1_000_000, output: 100_000 }, (db.prepare("SELECT id FROM users WHERE email = 'lena@example.com'").get() as { id: string }).id); // 0,15 $
  const ov = billing.billingOverview(30);
  assert.ok(ov.plans.find((p) => p.plan === 'free')!.users >= 1);
  const plus = ov.plans.find((p) => p.plan === 'plus')!;
  assert.equal(plus.priceCents, 800);
  assert.equal(billing.netCents(800), 630, '8 € → 6,30 € nach Steuer und Gebühr');
  assert.ok(ov.topUsers.length >= 1 && ov.topUsers[0]!.rank === 1);
  assert.ok(ov.mrrCents >= 0);
  assert.equal(ov.topUsers[0]!.name, 'Lena', 'Lena hat die höchsten Kosten');
  assert.ok(ov.plans.find((p) => p.plan === 'plus')!.avgCostEur > 0);
});

// ---------- Abos je Edition (Paket 14) ----------

test('Pläne je Edition: Students-Preise 5/9/19 €, Lernkarten- und Mitschrift-Limits, HÜ-Autopilot auch im Free-Abo', async () => {
  const { PLANS_BY_EDITION, effectivePlan } = await import('@stella/shared');
  assert.deepEqual(['free', 'plus', 'pro', 'max'].map((id) => PLANS_BY_EDITION.life[id as 'free'].priceCents), [0, 800, 1500, 3500]);
  assert.deepEqual(['free', 'plus', 'pro', 'max'].map((id) => PLANS_BY_EDITION.students[id as 'free'].priceCents), [0, 500, 900, 1900]);
  assert.deepEqual(['free', 'plus', 'pro', 'max'].map((id) => PLANS_BY_EDITION.students[id as 'free'].limits.flashcardsPerMonth), [2, 15, 50, 200]);
  assert.deepEqual(['free', 'plus', 'pro', 'max'].map((id) => PLANS_BY_EDITION.students[id as 'free'].limits.notesPerMonth), [1, 8, 25, 100]);
  assert.ok(PLANS_BY_EDITION.life.max.limits.flashcardsPerMonth === 0, 'im normalen Stella gibt es Lernkarten nicht');
  assert.equal(PLANS_BY_EDITION.students.free.limits.proTasksHomeworkOnly, true);
  assert.equal(effectivePlan('plus', { plus: { priceCents: 599 } }, 'students').priceCents, 599);
  assert.equal(effectivePlan('plus', { plus: { priceCents: 599 } }, 'life').priceCents, 599, 'Überschreibung gilt für die Edition, mit der sie gelesen wird');
});

test('Students-Konto: Checkout mit Students-Preis, Limits der Students-Pläne, Überschreibungen getrennt je Edition, Dashboard trennt sauber', async () => {
  const { createSession } = await import('./auth.ts');
  const sam = mk('Sam');
  db.prepare("UPDATE users SET edition = 'students' WHERE id = ?").run(sam().id);
  const auth = { authorization: `Bearer ${createSession(sam().id, 'test')}` };

  const res = await app.inject({ method: 'POST', url: '/api/billing/checkout', headers: auth, payload: { plan: 'plus', interval: 'month' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(stripeCalls.filter((c) => c.path === '/v1/checkout/sessions').at(-1)!.body.get('line_items[0][price_data][unit_amount]'), '500', 'Students Plus = 5 €');
  await app.inject({ method: 'POST', url: '/api/billing/checkout', headers: auth, payload: { plan: 'pro', interval: 'year' } });
  assert.equal(stripeCalls.filter((c) => c.path === '/v1/checkout/sessions').at(-1)!.body.get('line_items[0][price_data][unit_amount]'), '9000', 'Jahresabo: zwei Monate gratis');

  // Status zeigt die Pläne der eigenen Edition
  const status = (await app.inject({ method: 'GET', url: '/api/billing/status', headers: auth })).json();
  assert.equal(status.edition, 'students');
  assert.deepEqual(status.plans.map((p: { priceCents: number }) => p.priceCents), [0, 500, 900, 1900]);

  // Überschreibungen je Edition getrennt
  billing.setPlanOverrides({ plus: { priceCents: 700 } }, 'students');
  assert.equal(billing.planFor('plus', 'students').priceCents, 700);
  assert.equal(billing.planFor('plus', 'life').priceCents, 800, 'das normale Stella bleibt bei 8 €');
  billing.setPlanOverrides({}, 'students');
  assert.equal(billing.planFor('plus', 'students').priceCents, 500);

  // Lernkarten hängen am Wochenbudget der Students-Pläne (Plus ≈ 0,38 €/Woche); im normalen Stella gibt es sie nicht
  assert.ok(Math.abs(weeklyBudgetMicroUsd(billing.planFor('plus', 'students')) - 410_000) < 3_000);
  const check = () => billing.quotaFor(sam(), 'flashcards');
  assert.deepEqual([check().ok, check().limit], [true, 100], 'Grenze in Prozent');
  spend(sam().id, budgetOf(sam()));
  assert.deepEqual([check().ok, check().reason], [false, 'limit']);
  assert.equal(billing.quotaFor(sam(), 'notes').reason, 'limit');
  assert.equal(billing.quotaFor(mk('Life')(), 'flashcards').reason, 'unavailable');

  // Dashboard: je Edition und Summe
  const ov = billing.billingOverview(30);
  assert.ok(ov.editions.students.accounts >= 1);
  assert.ok(ov.editions.life.accounts >= 1);
  assert.equal(ov.total.accounts, ov.editions.life.accounts + ov.editions.students.accounts);
  assert.equal(ov.editions.students.plans.find((p) => p.plan === 'plus')!.priceCents, 500);
  assert.equal(ov.plans.find((p) => p.plan === 'plus')!.priceCents, 800, 'bisherige Felder = normales Stella');
});
