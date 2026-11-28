// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
// Aus einer E-Mail-Adresse erkennen, wie Stella das Postfach verbindet – damit niemand Server eintippen muss.
//
//   gmail.com / Google-Workspace-Domain (MX bei Google)     → "Mit Google verbinden"
//   outlook/hotmail/live/msn / Microsoft-365-Domain (MX)    → "Mit Microsoft verbinden"
//   icloud.com / me.com / mac.com                           → iCloud-Anleitung (App-Passwort)
//   alles andere                                            → IMAP/SMTP aus der Thunderbird-Datenbank
//                                                             (autoconfig.thunderbird.net) oder der Autoconfig der Domain

import { resolveMx } from 'node:dns/promises';

export type DetectKind = 'google' | 'microsoft' | 'icloud' | 'imap';
export interface ServerInfo { host: string; port: number; secure: boolean }
export interface Detected { kind: DetectKind; domain: string; imap?: ServerInfo; smtp?: ServerInfo }

const GOOGLE = /^(gmail|googlemail)\.com$/i;
const MICROSOFT = /^(outlook|hotmail|live|msn|passport|windowslive)\.[a-z.]+$/i;
const APPLE = /^(icloud|me|mac)\.com$/i;

// Für Tests austauschbar
let mxLookup: (domain: string) => Promise<{ exchange: string }[]> = resolveMx;
export function setMxLookup(f?: typeof mxLookup) { mxLookup = f ?? resolveMx; }

const withTimeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

async function byMx(domain: string): Promise<DetectKind | null> {
  try {
    const mx = (await withTimeout(mxLookup(domain), 4000)).map((m) => m.exchange.toLowerCase());
    if (mx.some((h) => /(^|\.)(google|googlemail)\.com$/.test(h))) return 'google';
    if (mx.some((h) => /\.(protection\.outlook\.com|outlook\.com)$/.test(h))) return 'microsoft';
    if (mx.some((h) => /(^|\.)icloud\.com$/.test(h))) return 'icloud';
  } catch { /* keine MX-Einträge oder DNS gerade nicht erreichbar */ }
  return null;
}

/** Thunderbird-Autoconfig lesen (einfaches XML, nur die Felder, die Stella braucht) */
export function parseAutoconfig(xml: string): { imap?: ServerInfo; smtp?: ServerInfo } {
  const pick = (tag: 'incomingServer' | 'outgoingServer', type: string): ServerInfo | undefined => {
    const re = new RegExp(`<${tag}[^>]*type="${type}"[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
    for (const m of xml.matchAll(re)) {
      const body = m[1] ?? '';
      const host = /<hostname>\s*([^<\s]+)\s*<\/hostname>/i.exec(body)?.[1];
      const port = Number(/<port>\s*(\d+)\s*<\/port>/i.exec(body)?.[1]);
      const socket = /<socketType>\s*([^<\s]+)\s*<\/socketType>/i.exec(body)?.[1]?.toUpperCase();
      if (!host || !port || socket === 'PLAIN' || host.includes('%')) continue;
      return { host: host.toLowerCase(), port, secure: socket === 'SSL' };
    }
    return undefined;
  };
  return { imap: pick('incomingServer', 'imap'), smtp: pick('outgoingServer', 'smtp') };
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'follow' });
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

async function autoconfig(domain: string): Promise<{ imap?: ServerInfo; smtp?: ServerInfo }> {
  for (const url of [`https://autoconfig.thunderbird.net/v1.1/${encodeURIComponent(domain)}`, `https://autoconfig.${domain}/mail/config-v1.1.xml`]) {
    const xml = await fetchText(url);
    if (!xml) continue;
    const found = parseAutoconfig(xml);
    if (found.imap) return found;
  }
  return {};
}

export async function detectMail(email: string): Promise<Detected> {
  const domain = (email.trim().toLowerCase().split('@')[1] ?? '').replace(/\.$/, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw new Error('Das sieht nicht nach einer E-Mail-Adresse aus');
  if (GOOGLE.test(domain)) return { kind: 'google', domain };
  if (MICROSOFT.test(domain)) return { kind: 'microsoft', domain };
  if (APPLE.test(domain)) return { kind: 'icloud', domain };
  const mx = await byMx(domain);
  if (mx) return { kind: mx, domain };
  const cfg = await autoconfig(domain);
  return {
    kind: 'imap', domain,
    imap: cfg.imap ?? { host: `imap.${domain}`, port: 993, secure: true },
    smtp: cfg.smtp ?? { host: `smtp.${domain}`, port: 587, secure: false },
  };
}
