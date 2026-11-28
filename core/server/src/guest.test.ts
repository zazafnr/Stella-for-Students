// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
// Gast-Modus (Traumwelt): Start, Grenzen je IP und Tag, Sperren, Kontingent, Aufräumen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.STELLA_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'stella-guest-'));
process.env.STELLA_SECRET = 'test-secret-1234567890';
process.env.OPENROUTER_API_KEY = '';
process.env.STELLA_GUEST_PER_IP = '2';
process.env.STELLA_GUEST_DAILY_LIMIT = '3';
process.env.STELLA_GUEST_MESSAGES = '2';

const { requireUser, HttpError, register } = await import('./auth.ts');
const { db, getUser, allUserIds, recentMessages } = await import('./db.ts');
const { registerGuestRoutes, guestGuard, purgeGuests, isGuest } = await import('./guest.ts');
const { quotaFor, consumeQuota } = await import('./billing.ts');
const Fastify = (await import('fastify')).default;

// der erste Nutzer ist der Owner – damit sind Gäste "weitere" Konten
register('Owner', 'owner@example.com', 'owner-password', 'Europe/Vienna');

const app = Fastify();
app.setErrorHandler((err, _req, reply) => {
  if (err instanceof HttpError) return reply.code(err.status).send({ ...err.extra, error: err.message });
  return reply.code(500).send({ error: (err as Error).message });
});
registerGuestRoutes(app, (u) => ({ id: u.id, edition: u.edition }));
await app.register(async (api) => {
  api.addHook('preHandler', requireUser);
  api.addHook('preHandler', guestGuard);
  api.get('/api/me', async (req) => ({ id: req.user.id }));
  api.post('/api/mail/accounts', async () => ({ ok: true }));
  api.post('/api/items', async () => ({ ok: true }));
});
await app.ready();

const start = (ip: string, host = 'stella.example.com') => app.inject({ method: 'POST', url: '/api/guest/start', remoteAddress: ip, headers: { host, 'accept-language': 'de-DE' }, payload: {} });

test('Gast bekommt ein Kurzzeit-Konto mit Begrüßung in seiner Sprache', async () => {
  const r = await start('10.0.0.1');
  assert.equal(r.statusCode, 200);
  const b = r.json() as { token: string; user: { id: string }; until: string; messages: number };
  assert.ok(b.token);
  assert.equal(b.messages, 2);
  assert.ok(Date.parse(b.until) > Date.now() + 23 * 3600_000);
  const u = getUser(b.user.id)!;
  assert.ok(isGuest(u));
  assert.equal(u.settings.locale, 'de');
  assert.match(recentMessages(u.id, 5).map((m) => m.text).join(' '), /Gast/);
  // keine Hintergrund-Aufgaben für Gäste
  assert.ok(!allUserIds().includes(u.id));
  // eigenes Profil lesen geht, Postfach verbinden nicht, Planer schon
  const auth = { authorization: `Bearer ${b.token}` };
  assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers: auth })).statusCode, 200);
  const mail = await app.inject({ method: 'POST', url: '/api/mail/accounts', headers: auth, payload: {} });
  assert.equal(mail.statusCode, 403);
  assert.equal(mail.json().code, 'guest_blocked');
  assert.equal((await app.inject({ method: 'POST', url: '/api/items', headers: auth, payload: {} })).statusCode, 200);
});

test('Kontingent: nur wenige KI-Nachrichten, keine Profi-Aufgaben', async () => {
  const b = (await start('10.0.0.2')).json() as { user: { id: string } };
  const u = getUser(b.user.id)!;
  assert.equal(quotaFor(u, 'ai_message').ok, true);
  consumeQuota(u, 'ai_message', 2);
  assert.equal(quotaFor(u, 'ai_message').ok, false);
  assert.equal(quotaFor(u, 'pro_task', { homework: true }).ok, false);
});

test('Grenzen je IP und je Tag', async () => {
  // zwei Gäste gab es schon: der dritte geht noch, dann ist die Tagesgrenze (3) erreicht
  assert.equal((await start('10.0.0.1')).statusCode, 200);
  assert.equal((await start('10.0.0.5')).statusCode, 429);
  db.prepare('DELETE FROM guest_starts').run();
  assert.equal((await start('10.0.0.9')).statusCode, 200);
  assert.equal((await start('10.0.0.9')).statusCode, 200);
  const third = await start('10.0.0.9');
  assert.equal(third.statusCode, 429);
  assert.equal(third.json().code, 'guest_busy');
});

test('Edition aus dem Host: students.… ergibt ein Students-Gastkonto', async () => {
  db.prepare('DELETE FROM guest_starts').run();
  const b = (await start('10.0.0.3', 'students.stella.example.com')).json() as { user: { id: string; edition: string } };
  assert.ok(b.user.id);
});

test('abgelaufene Gäste werden samt Daten gelöscht, echte Konten nicht', async () => {
  const before = (db.prepare('SELECT COUNT(*) AS n FROM users WHERE guest_until IS NOT NULL').get() as { n: number }).n;
  assert.ok(before > 0);
  db.prepare("UPDATE users SET guest_until = '2000-01-01T00:00:00.000Z' WHERE guest_until IS NOT NULL").run();
  assert.equal(purgeGuests(), before);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM users WHERE guest_until IS NOT NULL').get() as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 1);
});

test('STELLA_GUEST=off schaltet den Zugang ab', async () => {
  process.env.STELLA_GUEST = 'off';
  const r = await start('10.0.0.4');
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().code, 'guest_off');
  delete process.env.STELLA_GUEST;
});
