// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
// Termine aus Google Kalender bzw. Outlook-Kalender – über dieselbe Freigabe wie das Postfach (oauth.ts).
//
// Der Scheduler holt alle 15 Minuten den Hauptkalender (7 Tage zurück, 60 voraus) und legt ihn verschlüsselt ab
// (Geheimnis `calendar:external`). buildCalendar (calendar.ts) blendet die Termine dann ohne Netzabfrage ein.
// Nur lesen: Stella legt Termine weiterhin im eigenen Planer an (Aktionen mit Rückgängig, Kalender-Abo per ics).

import { addDays, todayIn, type CalendarBlock, type Ymd } from '@stella/shared';
import { getSecret, setSecret } from './auth.ts';
import { getUser } from './db.ts';
import { listAccounts, type MailAccount } from './mail.ts';
import { accessToken, hasCalendarScope } from './oauth.ts';

export interface ExternalEvent {
  id: string;
  title: string;
  date: Ymd;
  /** "HH:MM" in der Zeitzone des Nutzers; null = ganztägig */
  start: string | null;
  end: string | null;
  /** letzter Tag bei mehrtägigen Ganztags-Terminen */
  until?: Ymd;
  location?: string | null;
}

interface Stored { [accountId: string]: { label: string; events: ExternalEvent[]; syncedAt: string; error?: string | null } }

const KEY = 'calendar:external';
const PAST_DAYS = 7;
const FUTURE_DAYS = 60;

/** Datum und Uhrzeit eines Zeitpunkts in einer Zeitzone */
export function localParts(iso: string, timeZone: string): { date: Ymd; time: string } {
  const f = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(new Date(iso));
  const [date, time] = f.split(' ');
  return { date: date as Ymd, time: time!.slice(0, 5) };
}

interface GoogleEvent { id: string; status?: string; summary?: string; location?: string; start?: { date?: string; dateTime?: string }; end?: { date?: string; dateTime?: string } }

export function fromGoogle(items: GoogleEvent[], timeZone: string): ExternalEvent[] {
  const out: ExternalEvent[] = [];
  for (const e of items) {
    if (e.status === 'cancelled' || !e.start) continue;
    const title = e.summary?.trim() || '(ohne Titel)';
    if (e.start.date) {
      // Ganztags: end.date ist exklusiv
      const last = e.end?.date ? addDays(e.end.date as Ymd, -1) : (e.start.date as Ymd);
      out.push({ id: e.id, title, date: e.start.date as Ymd, start: null, end: null, ...(last > e.start.date ? { until: last } : {}), location: e.location ?? null });
    } else if (e.start.dateTime) {
      const s = localParts(e.start.dateTime, timeZone);
      const en = e.end?.dateTime ? localParts(e.end.dateTime, timeZone) : null;
      out.push({ id: e.id, title, date: s.date, start: s.time, end: en ? (en.date === s.date ? en.time : '23:59') : null, location: e.location ?? null });
    }
  }
  return out;
}

interface GraphEvent { id: string; subject?: string; isAllDay?: boolean; isCancelled?: boolean; start?: { dateTime: string }; end?: { dateTime: string }; location?: { displayName?: string } }

/** Graph liefert mit `Prefer: outlook.timezone` schon Ortszeit ("2026-11-28T10:00:00.0000000") */
export function fromGraph(items: GraphEvent[]): ExternalEvent[] {
  const out: ExternalEvent[] = [];
  for (const e of items) {
    if (e.isCancelled || !e.start) continue;
    const title = e.subject?.trim() || '(ohne Titel)';
    const date = e.start.dateTime.slice(0, 10) as Ymd;
    const endDate = e.end?.dateTime.slice(0, 10) as Ymd | undefined;
    const location = e.location?.displayName || null;
    if (e.isAllDay) {
      const last = endDate ? addDays(endDate, -1) : date;
      out.push({ id: e.id, title, date, start: null, end: null, ...(last > date ? { until: last } : {}), location });
    } else {
      out.push({ id: e.id, title, date, start: e.start.dateTime.slice(11, 16), end: endDate === date ? e.end!.dateTime.slice(11, 16) : '23:59', location });
    }
  }
  return out;
}

async function getJson<T>(url: string, token: string, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, ...headers }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? 'Kalender nicht freigegeben' : `Kalender antwortet mit ${res.status}`);
  return res.json() as Promise<T>;
}

async function fetchEvents(userId: string, account: MailAccount, timeZone: string, from: Ymd, to: Ymd): Promise<ExternalEvent[]> {
  const token = await accessToken(account, userId, 'calendar');
  if (account.oauth!.provider === 'google') {
    const q = new URLSearchParams({
      timeMin: `${from}T00:00:00Z`, timeMax: `${addDays(to, 1)}T00:00:00Z`, singleEvents: 'true', orderBy: 'startTime', maxResults: '500',
    });
    const data = await getJson<{ items?: GoogleEvent[] }>(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${q}`, token);
    return fromGoogle(data.items ?? [], timeZone);
  }
  const q = new URLSearchParams({
    startDateTime: `${from}T00:00:00`, endDateTime: `${addDays(to, 1)}T00:00:00`, $top: '500',
    $select: 'id,subject,isAllDay,isCancelled,start,end,location',
  });
  const data = await getJson<{ value?: GraphEvent[] }>(`https://graph.microsoft.com/v1.0/me/calendarView?${q}`, token, { Prefer: `outlook.timezone="${timeZone}"` });
  return fromGraph(data.value ?? []);
}

export const calendarAccounts = (userId: string) => listAccounts(userId).filter((a) => a.oauth && hasCalendarScope(a.oauth.provider, a.oauth.scopes));

/** Alle verbundenen Kalender eines Nutzers neu holen. Fehler bleiben je Konto stehen, die anderen laufen weiter. */
export async function syncExternalCalendars(userId: string): Promise<void> {
  const user = getUser(userId);
  if (!user) return;
  const accounts = calendarAccounts(userId);
  const old = getSecret<Stored>(userId, KEY) ?? {};
  if (!accounts.length) {
    if (Object.keys(old).length) setSecret(userId, KEY, {});
    return;
  }
  const today = todayIn(user.timeZone);
  const from = addDays(today, -PAST_DAYS);
  const to = addDays(today, FUTURE_DAYS);
  const next: Stored = {};
  for (const a of accounts) {
    try {
      next[a.id] = { label: a.label, events: await fetchEvents(userId, a, user.timeZone, from, to), syncedAt: new Date().toISOString(), error: null };
    } catch (err) {
      // alte Termine behalten, bis es wieder klappt
      next[a.id] = { label: a.label, events: old[a.id]?.events ?? [], syncedAt: old[a.id]?.syncedAt ?? new Date().toISOString(), error: (err as Error).message };
    }
  }
  setSecret(userId, KEY, next);
}

/** Blöcke für den Kalender (calendar.ts) – ohne Netz, aus dem letzten Abgleich */
export function externalBlocks(userId: string, from: Ymd, to: Ymd): CalendarBlock[] {
  const stored = getSecret<Stored>(userId, KEY);
  if (!stored) return [];
  const blocks: CalendarBlock[] = [];
  for (const [accountId, entry] of Object.entries(stored)) {
    for (const e of entry.events) {
      const last = e.until ?? e.date;
      if (last < from || e.date > to) continue;
      for (let d = e.date < from ? from : e.date; d <= last && d <= to; d = addDays(d, 1)) {
        blocks.push({
          id: `ext:${accountId}:${e.id}:${d}`, kind: 'event', title: e.title, date: d, start: e.start, end: e.end,
          status: 'open', location: e.location ?? null, detail: entry.label,
        });
      }
    }
  }
  return blocks;
}
