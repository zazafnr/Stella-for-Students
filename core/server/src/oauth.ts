// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
// Postfach (und Kalender) per Klick verbinden: „Mit Google verbinden“ / „Mit Microsoft verbinden“.
//
// Ablauf (OAuth 2.0, Authorization Code):
//   App fragt /api/oauth/<anbieter>/start → bekommt die Anmelde-Adresse mit signiertem `state`
//   → Nutzer meldet sich beim Anbieter an und tippt „Zulassen“ → Rückkehr zu /api/oauth/<anbieter>/callback
//   → Stella tauscht den Code gegen ein Refresh-Token und legt das Postfach an.
// Eine Freigabe deckt Mail (IMAP lesen/sortieren, SMTP senden) und – falls erlaubt – den Kalender ab.
// Das Refresh-Token liegt verschlüsselt wie alle Zugangsdaten (setSecret). Für IMAP/SMTP holt Stella daraus
// jeweils ein kurzlebiges Access-Token (XOAUTH2).
//
// Einmalig nötig (nur Betreiber, nie Kunden): OAuth-Clients beim Anbieter →
//   GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET (docs/google-oauth.md)
//   MICROSOFT_CLIENT_ID/MICROSOFT_CLIENT_SECRET (docs/microsoft-oauth.md)

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';
import { newId } from './db.ts';
import { listAccounts, PRESETS, saveAccounts, type MailAccount, type MailProvider } from './mail.ts';

export type OAuthClient = 'web' | 'desktop' | 'ios';
export type OAuthProvider = 'google' | 'microsoft';
export const OAUTH_PROVIDERS: OAuthProvider[] = ['google', 'microsoft'];
export const isOAuthProvider = (p: string): p is OAuthProvider => (OAUTH_PROVIDERS as string[]).includes(p);

interface ProviderDef {
  authUrl: string;
  tokenUrl: string;
  /** Bereiche für Postfach + Kalender in einer Freigabe */
  scopes: string[];
  /** Bereich, ohne den kein Postfach geht */
  mailScope: string;
  /** Bereich für den Kalender (lesen) */
  calendarScope: string;
  /** Postfach-Art in mail.ts (IMAP/SMTP-Preset) */
  mailProvider: Exclude<MailProvider, 'icloud' | 'other'>;
  extraAuth: Record<string, string>;
  clientId: () => string;
  clientSecret: () => string;
}

export const PROVIDERS: Record<OAuthProvider, ProviderDef> = {
  google: {
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    // volles IMAP-Postfach (lesen, verschieben, Papierkorb, senden) + Termine lesen + Adresse
    scopes: ['openid', 'email', 'https://mail.google.com/', 'https://www.googleapis.com/auth/calendar.events.readonly'],
    mailScope: 'https://mail.google.com/',
    calendarScope: 'https://www.googleapis.com/auth/calendar.events.readonly',
    mailProvider: 'gmail',
    // ohne "consent" liefert Google beim zweiten Mal kein Refresh-Token; einzelne Bereiche nachträglich ergänzbar
    extraAuth: { access_type: 'offline', prompt: 'consent select_account', include_granted_scopes: 'true' },
    clientId: () => config.google.clientId,
    clientSecret: () => config.google.clientSecret,
  },
  microsoft: {
    // "common": private Microsoft-Konten (outlook.com, hotmail, live) und Schul-/Firmenkonten (Microsoft 365)
    authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    // Zustimmung für Outlook (IMAP/SMTP) und Graph (Kalender) auf einmal; Tokens gibt es je Ressource,
    // beide holt Stella mit demselben Refresh-Token
    scopes: ['openid', 'email', 'offline_access', 'https://outlook.office.com/IMAP.AccessAsUser.All', 'https://outlook.office.com/SMTP.Send', 'https://graph.microsoft.com/Calendars.Read'],
    mailScope: 'https://outlook.office.com/IMAP.AccessAsUser.All',
    calendarScope: 'https://graph.microsoft.com/Calendars.Read',
    mailProvider: 'outlook',
    extraAuth: { prompt: 'select_account', response_mode: 'query' },
    clientId: () => config.microsoft.clientId,
    clientSecret: () => config.microsoft.clientSecret,
  },
};

export const providerConfigured = (p: OAuthProvider) => !!(PROVIDERS[p].clientId() && PROVIDERS[p].clientSecret());
export const googleConfigured = () => providerConfigured('google');
export const microsoftConfigured = () => providerConfigured('microsoft');
export const redirectUri = (p: OAuthProvider = 'google') => `${config.publicUrl}/api/oauth/${p}/callback`;

interface State {
  u: string; c: OAuthClient; n: string; exp: number;
  /** Anbieter (fehlt bei alten Links: Google) */
  pv?: OAuthProvider;
  /** 'link': nur eine E-Mail-Adresse bestätigen, kein Postfachzugriff */
  p?: 'link';
}

const sign = (data: string) => createHmac('sha256', `oauth:${config.secret || 'stella'}`).update(data).digest('base64url');

export function makeState(userId: string, client: OAuthClient, purpose?: State['p'], provider: OAuthProvider = 'google'): string {
  const body = Buffer.from(JSON.stringify({
    u: userId, c: client, n: randomBytes(8).toString('hex'), exp: Date.now() + 15 * 60_000,
    ...(provider !== 'google' ? { pv: provider } : {}), ...(purpose ? { p: purpose } : {}),
  } satisfies State)).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function readState(state: string): (State & { pv: OAuthProvider }) | null {
  const [body, mac] = state.split('.');
  if (!body || !mac) return null;
  const expected = Buffer.from(sign(body));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, 'base64url').toString()) as State;
    return s.exp > Date.now() ? { ...s, pv: s.pv ?? 'google' } : null;
  } catch {
    return null;
  }
}

/** Anmelde-Adresse für „Postfach verbinden“ (Mail + Kalender in einer Freigabe) */
export function authUrl(provider: OAuthProvider, userId: string, client: OAuthClient, loginHint?: string): string {
  const def = PROVIDERS[provider];
  const q = new URLSearchParams({
    client_id: def.clientId(),
    redirect_uri: redirectUri(provider),
    response_type: 'code',
    scope: def.scopes.join(' '),
    state: makeState(userId, client, undefined, provider),
    ...def.extraAuth,
  });
  if (loginHint) q.set('login_hint', loginHint);
  return `${def.authUrl}?${q}`;
}

export const googleAuthUrl = (userId: string, client: OAuthClient, loginHint?: string) => authUrl('google', userId, client, loginHint);

/** Nur die Adresse bestätigen (Bereiche openid + email): kein Zugriff auf das Postfach, braucht keine Prüfung durch Google. */
export function googleLinkUrl(userId: string, client: OAuthClient): string {
  const q = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: redirectUri('google'),
    response_type: 'code',
    scope: 'openid email',
    prompt: 'select_account',
    state: makeState(userId, client, 'link'),
  });
  return `${PROVIDERS.google.authUrl}?${q}`;
}

interface TokenResponse { access_token: string; expires_in: number; refresh_token?: string; id_token?: string; scope?: string; error?: string; error_description?: string }

async function tokenRequest(provider: OAuthProvider, params: Record<string, string>): Promise<TokenResponse> {
  const def = PROVIDERS[provider];
  const res = await fetch(def.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: def.clientId(), client_secret: def.clientSecret(), ...params }),
  });
  const data = await res.json().catch(() => ({})) as TokenResponse;
  if (!res.ok || data.error) throw new Error(data.error_description || data.error || `${provider === 'google' ? 'Google' : 'Microsoft'} antwortet mit ${res.status}`);
  return data;
}

/** Angaben aus dem ID-Token. Das Token kommt direkt vom Anbieter über TLS – eine Signaturprüfung ist hier nicht nötig. */
function idClaims(idToken: string | undefined): { email?: string; email_verified?: boolean; preferred_username?: string } {
  const payload = idToken?.split('.')[1];
  if (!payload) return {};
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch { return {}; }
}

function emailFromIdToken(idToken: string | undefined): string | null {
  const c = idClaims(idToken);
  const email = c.email ?? (c.preferred_username?.includes('@') ? c.preferred_username : undefined);
  return email ? email.toLowerCase() : null;
}

/** Bereiche der Mail-Ressource (bei Microsoft: Outlook) – nur diese stehen in der Token-Antwort */
const mailResourceScopes = (provider: OAuthProvider) => PROVIDERS[provider].scopes.filter((s) => !s.startsWith('https://graph.microsoft.com/'));

/**
 * Bereiche, die der Nutzer wirklich erlaubt hat (Google zeigt einzelne Häkchen).
 * Microsoft nennt in der Antwort nur die Bereiche der eingelösten Ressource (Outlook); den Kalender
 * (Graph) merkt sich Stella als erlaubt – klappt das Graph-Token später nicht, bleibt der Kalender einfach leer.
 */
export function grantedScopes(provider: OAuthProvider, t: Pick<TokenResponse, 'scope'>): string[] {
  if (!t.scope) return PROVIDERS[provider].scopes;
  const given = t.scope.split(/\s+/).filter(Boolean);
  return provider === 'microsoft' ? [...given, PROVIDERS.microsoft.calendarScope] : given;
}

export const hasMailScope = (provider: OAuthProvider, scopes: string[] | undefined) => !scopes || scopes.includes(PROVIDERS[provider].mailScope);
export const hasCalendarScope = (provider: OAuthProvider, scopes: string[] | undefined) =>
  !!scopes?.some((s) => s === PROVIDERS[provider].calendarScope || (provider === 'google' && s === 'https://www.googleapis.com/auth/calendar.events')
    || (provider === 'microsoft' && /graph\.microsoft\.com\/Calendars\.(Read|ReadWrite)$/.test(s)));

/** Code aus dem Callback einlösen: die von Google bestätigte Adresse zurückgeben (für „Mail an Stella“). */
export async function finishGoogleLink(code: string): Promise<string> {
  const tokens = await tokenRequest('google', { code, grant_type: 'authorization_code', redirect_uri: redirectUri('google') });
  const claims = idClaims(tokens.id_token);
  if (!claims.email) throw new Error('Google hat keine E-Mail-Adresse mitgeschickt');
  if (claims.email_verified === false) throw new Error('Google hat diese Adresse nicht als bestätigt gemeldet');
  return claims.email.toLowerCase();
}

export class MissingMailScope extends Error {}

/** Code aus dem Callback einlösen und das Postfach anlegen (oder ein App-Passwort-Postfach umstellen). */
export async function finishConnect(provider: OAuthProvider, userId: string, code: string, maxAccounts = Infinity): Promise<MailAccount> {
  const def = PROVIDERS[provider];
  const name = provider === 'google' ? 'Google' : 'Microsoft';
  const tokens = await tokenRequest(provider, {
    code, grant_type: 'authorization_code', redirect_uri: redirectUri(provider),
    ...(provider === 'microsoft' ? { scope: mailResourceScopes('microsoft').join(' ') } : {}),
  });
  const email = emailFromIdToken(tokens.id_token);
  if (!email) throw new Error(`${name} hat keine E-Mail-Adresse mitgeschickt`);
  const existing = listAccounts(userId);
  const old = existing.find((a) => a.user.toLowerCase() === email);
  if (!old && existing.length >= maxAccounts) throw new Error(`Mit deinem Abo gehen höchstens ${maxAccounts} Postfächer – entferne erst eines oder wechsle das Abo.`);
  const scopes = [...new Set([...grantedScopes(provider, tokens), ...(old?.oauth?.provider === provider ? old.oauth.scopes ?? [] : [])])];
  if (!hasMailScope(provider, scopes)) throw new MissingMailScope(`Ohne das Häkchen für E-Mails kann Stella dein Postfach nicht sortieren. Bitte nochmal verbinden und bei ${name} alles erlauben.`);
  const refreshToken = tokens.refresh_token ?? (old?.oauth?.provider === provider ? old.oauth.refreshToken : undefined);
  if (!refreshToken) {
    throw new Error(provider === 'google'
      ? 'Google hat kein Refresh-Token geschickt – bitte unter myaccount.google.com → Sicherheit → Drittanbieter-Zugriff Stella entfernen und nochmal verbinden.'
      : 'Microsoft hat kein Refresh-Token geschickt – bitte nochmal verbinden.');
  }

  const account: MailAccount = {
    id: old?.id ?? newId(), provider: def.mailProvider, label: old?.label ?? email, ...PRESETS[def.mailProvider],
    user: email, pass: '', oauth: { provider, refreshToken, scopes },
  };
  saveAccounts(userId, old ? existing.map((a) => (a.id === old.id ? account : a)) : [...existing, account]);
  cache.set(cacheKey(account, 'mail'), { token: tokens.access_token, exp: Date.now() + (tokens.expires_in - 60) * 1000 });
  return account;
}

/** Alter Name, bleibt für bestehende Aufrufer */
export const finishGoogle = (userId: string, code: string) => finishConnect('google', userId, code);

const cache = new Map<string, { token: string; exp: number }>();
const cacheKey = (a: MailAccount, what: 'mail' | 'calendar') => `${a.id}:${what}`;

/**
 * Gültiges Access-Token (aus dem Zwischenspeicher oder frisch per Refresh-Token).
 * `what = 'calendar'` holt bei Microsoft ein Token für Graph statt für Outlook-IMAP.
 * Mit `userId` speichert Stella ein neues Refresh-Token, wenn der Anbieter es austauscht (Microsoft tut das).
 */
export async function accessToken(account: MailAccount, userId?: string, what: 'mail' | 'calendar' = 'mail'): Promise<string> {
  const hit = cache.get(cacheKey(account, what));
  if (hit && hit.exp > Date.now()) return hit.token;
  if (!account.oauth) throw new Error('Kein Anbieter-Zugang hinterlegt');
  const provider = account.oauth.provider;
  const name = provider === 'google' ? 'Google' : 'Microsoft';
  if (!providerConfigured(provider)) throw new Error(`Die ${name}-Anmeldung ist auf dem Server gerade nicht verfügbar`);
  try {
    const params: Record<string, string> = { refresh_token: account.oauth.refreshToken, grant_type: 'refresh_token' };
    if (provider === 'microsoft') {
      params.scope = what === 'calendar' ? `offline_access ${PROVIDERS.microsoft.calendarScope}` : mailResourceScopes('microsoft').join(' ');
    }
    const t = await tokenRequest(provider, params);
    cache.set(cacheKey(account, what), { token: t.access_token, exp: Date.now() + (t.expires_in - 60) * 1000 });
    if (userId && t.refresh_token && t.refresh_token !== account.oauth.refreshToken) {
      const fresh = t.refresh_token;
      account.oauth.refreshToken = fresh;
      saveAccounts(userId, listAccounts(userId).map((a) => (a.id === account.id && a.oauth ? { ...a, oauth: { ...a.oauth, refreshToken: fresh } } : a)));
    }
    return t.access_token;
  } catch (err) {
    throw new Error(`${name}-Zugang abgelaufen oder entzogen – bitte in den Einstellungen neu verbinden (${(err as Error).message})`);
  }
}

// ----- Seiten nach der Anmeldung -----

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export type FinishWhat = 'gmail' | 'outlook' | 'link';

const TITLES: Record<FinishWhat, string> = {
  gmail: 'Gmail ist verbunden',
  outlook: 'Outlook ist verbunden',
  link: 'Adresse ist verknüpft',
};

/** Wohin es nach der Anmeldung zurückgeht: Web-App, iOS-App (fängt stella-auth:// ab) oder eine Abschlussseite für den Browser. */
export function finishTarget(client: OAuthClient, ok: boolean, message: string, what: FinishWhat = 'gmail'): { redirect?: string; html?: string } {
  const q = new URLSearchParams({ provider: what === 'link' ? 'address' : what, ok: ok ? '1' : '0', message });
  if (client === 'ios') return { redirect: `stella-auth://done?${q}` };
  if (client === 'web') return { redirect: `${config.publicUrl}/?${q}#settings` };
  return {
    html: `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Stella</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:Inter,"Segoe UI",system-ui,sans-serif;color:#0F2A4A;
background:linear-gradient(180deg,#CFE6FF,#E8F3FF 45%,#F5F9FF)}
.card{background:#fff;border-radius:24px;padding:36px 40px;max-width:420px;text-align:center;box-shadow:0 20px 60px rgba(31,111,235,.15)}
h1{font-size:22px;margin:12px 0 8px}p{color:#5B7190;line-height:1.5;margin:0}.big{font-size:44px}
</style></head><body><div class="card"><div class="big">${ok ? '✅' : '😕'}</div>
<h1>${ok ? TITLES[what] : 'Das hat nicht geklappt'}</h1><p>${esc(message)}</p>
<p style="margin-top:14px">Du kannst dieses Fenster schließen und zu Stella zurückgehen.</p></div></body></html>`,
  };
}
