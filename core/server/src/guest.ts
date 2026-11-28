// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
// Gast-Modus: Besucher der Traumwelt auf evolsior.com probieren die echte Stella (Free) ohne Konto.
// Die Web-App ruft mit ?guest=1 `POST /api/guest/start` auf (gleiche Herkunft, kein CORS) und bekommt ein Kurzzeit-Konto:
// 24 h gültig, wenige KI-Nachrichten, keine Mails/Telegram/Push/Integrationen/Zahlungen; danach wird alles gelöscht.

import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isLocale, matchLocale, type Edition, type Locale } from '@stella/shared';
import { config } from './config.ts';
import { db, getUser, newId, now, addMessage, type User } from './db.ts';
import { createSession, hashPassword, HttpError } from './auth.ts';
import { requestEdition } from './editions/registry.ts';
import { tr } from './locale.ts';
import { wipeUser } from './signup.ts';

/** Schalter und Grenzen (Env). STELLA_GUEST=off schaltet den Gastzugang ab. */
export const guestConfig = () => ({
  enabled: (process.env.STELLA_GUEST ?? 'on') !== 'off',
  hours: Math.max(1, Number(process.env.STELLA_GUEST_HOURS ?? 24)),
  messages: Math.max(0, Number(process.env.STELLA_GUEST_MESSAGES ?? 10)),
  perIp: Math.max(1, Number(process.env.STELLA_GUEST_PER_IP ?? 3)),
  perDay: Math.max(0, Number(process.env.STELLA_GUEST_DAILY_LIMIT ?? 300)),
});

/** Gastkonto? (Spalte guest_until gesetzt) */
export function isGuest(user: Pick<User, 'id'>): boolean {
  const r = db.prepare('SELECT guest_until AS g FROM users WHERE id = ?').get(user.id) as { g: string | null } | undefined;
  return !!r?.g;
}

export function guestUntil(user: Pick<User, 'id'>): string | null {
  return (db.prepare('SELECT guest_until AS g FROM users WHERE id = ?').get(user.id) as { g: string | null } | undefined)?.g ?? null;
}

const day = () => new Date().toISOString().slice(0, 10);
// IP nur gehasht und nur mit Tag gespeichert (Missbrauchsschutz), nach zwei Tagen weg
const ipKey = (ip: string) => createHash('sha256').update(`${config.secret}:guest:${ip}`).digest('hex').slice(0, 32);

export function startGuest(ip: string, edition: Edition, locale: Locale, timeZone: string) {
  const c = guestConfig();
  if (!c.enabled) throw new HttpError(403, 'guest_off', { code: 'guest_off' });
  const today = day();
  const total = (db.prepare('SELECT COALESCE(SUM(count), 0) AS n FROM guest_starts WHERE day = ?').get(today) as { n: number }).n;
  if (total >= c.perDay) throw new HttpError(429, 'guest_busy', { code: 'guest_busy' });
  const key = ipKey(ip);
  const mine = (db.prepare('SELECT count FROM guest_starts WHERE ip_hash = ? AND day = ?').get(key, today) as { count: number } | undefined)?.count ?? 0;
  if (mine >= c.perIp) throw new HttpError(429, 'guest_busy', { code: 'guest_busy' });

  const id = newId();
  const until = new Date(Date.now() + c.hours * 3600_000).toISOString();
  const name = edition === 'students' ? 'Student' : 'Guest';
  db.prepare(`INSERT INTO users (id, name, email, password_hash, time_zone, ingest_token, created_at, role, verified, settings, edition, guest_until)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'user', 1, ?, ?, ?)`)
    .run(id, name, `guest-${id}@guest.invalid`, hashPassword(randomBytes(24).toString('base64url')), timeZone || config.defaultTimeZone,
      randomBytes(24).toString('base64url'), now(), JSON.stringify({ onboarding: 'done', locale }), edition, until);
  db.prepare(`INSERT INTO guest_starts (ip_hash, day, count) VALUES (?, ?, 1) ON CONFLICT(ip_hash, day) DO UPDATE SET count = count + 1`).run(key, today);
  const user = getUser(id)!;
  addMessage(id, 'assistant', tr(user, edition === 'students' ? 'guest.welcome.students' : 'guest.welcome'));
  return { token: createSession(id, 'guest'), user, until };
}

/** abgelaufene Gäste samt Daten löschen, alte IP-Zähler entfernen */
export function purgeGuests(): number {
  const rows = db.prepare('SELECT id FROM users WHERE guest_until IS NOT NULL AND guest_until < ?').all(now()) as { id: string }[];
  for (const r of rows) { const u = getUser(r.id); if (u) wipeUser(u); }
  db.prepare('DELETE FROM guest_starts WHERE day < ?').run(new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10));
  return rows.length;
}

/**
 * Was Gäste nicht dürfen: alles, was nach außen wirkt, Zugangsdaten speichert, Geld kostet oder das Konto verändert.
 * Chat, Planer, Kalender, Listen, Ziele, Erinnerungen, Wetter und News bleiben offen.
 */
const BLOCKED: RegExp[] = [
  /^\/api\/mail\//, /^\/api\/telegram/, /^\/api\/push\/(subscribe|test)/, /^\/api\/billing\//, /^\/api\/password/, /^\/api\/me$/,
  /^\/api\/admin\//, /^\/api\/settings\/(keys|server)/, /^\/api\/addresses/, /^\/api\/oauth/, /^\/api\/untis/, /^\/api\/books/,
  /^\/api\/handwriting/, /^\/api\/screentime/, /^\/api\/finance/, /^\/api\/login-link/, /^\/api\/export/,
];

/** preHandler nach requireUser: Gäste von gesperrten Bereichen fernhalten (Lesen des eigenen Profils bleibt erlaubt) */
export async function guestGuard(req: FastifyRequest, reply: FastifyReply) {
  if (!req.user || !isGuest(req.user)) return;
  const url = req.url.split('?')[0]!;
  if (url === '/api/me' && req.method === 'GET') return;
  if (BLOCKED.some((re) => re.test(url))) return reply.code(403).send({ error: tr(req.user, 'guest.blocked'), code: 'guest_blocked' });
}

export function registerGuestRoutes(app: FastifyInstance, publicUser: (u: User) => unknown) {
  app.post('/api/guest/start', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const locale: Locale = isLocale(b.locale) ? b.locale : matchLocale(req.headers['accept-language']);
    const tz = typeof b.timeZone === 'string' ? b.timeZone.slice(0, 60) : '';
    try {
      const { token, user, until } = startGuest(req.ip, requestEdition(req), locale, tz);
      return { token, user: publicUser(user), until, messages: guestConfig().messages };
    } catch (err) {
      if (err instanceof HttpError && (err.message === 'guest_busy' || err.message === 'guest_off')) {
        const fake = { settings: { locale } } as unknown as User;
        return reply.code(err.status).send({ error: tr(fake, 'guest.unavailable'), code: err.message });
      }
      throw err;
    }
  });
}
