// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.STELLA_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'stella-extcal-'));
process.env.STELLA_SECRET = 'test-secret-1234567890';
process.env.STELLA_PUBLIC_URL = 'https://stella.example.at';
process.env.GOOGLE_CLIENT_ID = 'g';
process.env.GOOGLE_CLIENT_SECRET = 'g';
process.env.STELLA_ALLOW_REGISTRATION = 'true';

const { register } = await import('./auth.ts');
const { saveAccounts } = await import('./mail.ts');
const { externalBlocks, fromGoogle, fromGraph, localParts, syncExternalCalendars } = await import('./connected-calendar.ts');
const { buildCalendar } = await import('./calendar.ts');
const { addDays, todayIn } = await import('@stella/shared');

const { user } = register('Lukas', 'lukas@example.com', 'supergeheim', 'Europe/Vienna');
const today = todayIn('Europe/Vienna');

test('Zeitpunkte landen in der Zeitzone des Nutzers', () => {
  assert.deepEqual(localParts('2026-11-28T09:30:00Z', 'Europe/Vienna'), { date: '2026-11-28', time: '10:30' });
});

test('Google: Ganztags mehrtägig, abgesagt weg, über Mitternacht bis 23:59', () => {
  const ev = fromGoogle([
    { id: '1', summary: 'Urlaub', start: { date: '2026-12-01' }, end: { date: '2026-12-04' } },
    { id: '2', status: 'cancelled', summary: 'weg', start: { dateTime: '2026-12-01T10:00:00+01:00' } },
    { id: '3', summary: 'Party', start: { dateTime: '2026-12-05T21:00:00+01:00' }, end: { dateTime: '2026-12-06T02:00:00+01:00' } },
  ], 'Europe/Vienna');
  assert.deepEqual(ev.map((e) => [e.id, e.date, e.start, e.end, e.until]), [['1', '2026-12-01', null, null, '2026-12-03'], ['3', '2026-12-05', '21:00', '23:59', undefined]]);
});

test('Outlook: Ortszeit kommt fertig, Ganztags-Ende exklusiv', () => {
  const ev = fromGraph([
    { id: 'a', subject: 'Elternabend', start: { dateTime: '2026-12-02T18:00:00.0000000' }, end: { dateTime: '2026-12-02T19:30:00.0000000' }, location: { displayName: 'Aula' } },
    { id: 'b', subject: 'Feiertag', isAllDay: true, start: { dateTime: '2026-12-08T00:00:00.0000000' }, end: { dateTime: '2026-12-09T00:00:00.0000000' } },
  ]);
  assert.deepEqual(ev.map((e) => [e.date, e.start, e.end, e.until, e.location]), [['2026-12-02', '18:00', '19:30', undefined, 'Aula'], ['2026-12-08', null, null, undefined, null]]);
});

test('Abgleich legt Termine ab; Kalender zeigt sie und rechnet sie als belegt', async () => {
  saveAccounts(user.id, [{ id: 'g1', provider: 'gmail', label: 'Privat', host: 'imap.gmail.com', port: 993, user: 'l@gmail.com', pass: '',
    oauth: { provider: 'google', refreshToken: 'r', scopes: ['https://mail.google.com/', 'https://www.googleapis.com/auth/calendar.events.readonly'] } }]);
  const tomorrow = addDays(today, 1);
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes('oauth2.googleapis.com')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
    assert.match(String(url), /calendars\/primary\/events/);
    return new Response(JSON.stringify({ items: [{ id: 'e1', summary: 'Zahnarzt', start: { dateTime: `${tomorrow}T10:00:00+01:00` }, end: { dateTime: `${tomorrow}T11:00:00+01:00` } }] }), { status: 200 });
  }) as typeof fetch;
  await syncExternalCalendars(user.id);
  const blocks = externalBlocks(user.id, tomorrow, tomorrow);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.title, 'Zahnarzt');
  assert.equal(blocks[0]!.detail, 'Privat');
  const cal = buildCalendar(user, tomorrow, tomorrow);
  const day = cal.days[0]!;
  assert.ok(day.blocks.some((b) => b.title === 'Zahnarzt' && b.kind === 'event' && !b.itemId));
  assert.ok(!day.free.some((f) => f.start <= '10:00' && f.end >= '11:00'), 'Termin zählt als belegt');
});

test('Fehler beim Abgleich: alte Termine bleiben, Konto ohne Kalender-Recht wird nicht abgefragt', async () => {
  globalThis.fetch = (async (url: string) => (String(url).includes('oauth2')
    ? new Response(JSON.stringify({ access_token: 't2', expires_in: 3600 }), { status: 200 })
    : new Response('{}', { status: 500 }))) as typeof fetch;
  await syncExternalCalendars(user.id);
  assert.equal(externalBlocks(user.id, addDays(today, 1), addDays(today, 1)).length, 1);

  saveAccounts(user.id, [{ id: 'g2', provider: 'gmail', label: 'Nur Mail', host: 'imap.gmail.com', port: 993, user: 'm@gmail.com', pass: '',
    oauth: { provider: 'google', refreshToken: 'r', scopes: ['https://mail.google.com/'] } }]);
  globalThis.fetch = (async () => { throw new Error('darf nicht abgefragt werden'); }) as typeof fetch;
  await syncExternalCalendars(user.id);
  assert.equal(externalBlocks(user.id, addDays(today, -7), addDays(today, 60)).length, 0);
});
