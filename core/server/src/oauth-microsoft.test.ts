// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.STELLA_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'stella-oauth-ms-'));
process.env.STELLA_SECRET = 'test-secret-1234567890';
process.env.STELLA_PUBLIC_URL = 'https://stella.example.at';
process.env.MICROSOFT_CLIENT_ID = 'ms-client';
process.env.MICROSOFT_CLIENT_SECRET = 'ms-geheim';
process.env.STELLA_ALLOW_REGISTRATION = 'true';

const { register } = await import('./auth.ts');
const { listAccounts, publicAccounts, saveAccounts } = await import('./mail.ts');
const { accessToken, authUrl, finishConnect, grantedScopes, MissingMailScope, readState, PROVIDERS } = await import('./oauth.ts');

const { user } = register('Mia', 'mia@example.com', 'supergeheim', 'Europe/Vienna');

// Microsoft nachbauen: Token-Endpunkt; Refresh liefert ein neues Refresh-Token (Rotation)
const calls: { url: string; body: URLSearchParams }[] = [];
let grantedScope = 'openid email offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send';
globalThis.fetch = (async (url: string, init?: { body?: URLSearchParams }) => {
  const body = new URLSearchParams(String(init?.body));
  calls.push({ url: String(url), body });
  const idToken = `x.${Buffer.from(JSON.stringify({ preferred_username: 'Mia@Outlook.com' })).toString('base64url')}.y`;
  const data = body.get('grant_type') === 'authorization_code'
    ? { access_token: 'ms-access-1', expires_in: 3600, refresh_token: 'ms-refresh-1', id_token: idToken, scope: grantedScope }
    : { access_token: `ms-access-${body.get('scope')?.includes('graph') ? 'graph' : 'mail'}`, expires_in: 3600, refresh_token: 'ms-refresh-2' };
  return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;

test('Microsoft: eine Freigabe für Outlook-Mail und Kalender, Rückkehr auf eigenen Pfad', () => {
  const url = new URL(authUrl('microsoft', user.id, 'ios'));
  assert.equal(url.host, 'login.microsoftonline.com');
  assert.match(url.pathname, /\/common\//);
  assert.equal(url.searchParams.get('redirect_uri'), 'https://stella.example.at/api/oauth/microsoft/callback');
  const scope = url.searchParams.get('scope')!;
  assert.match(scope, /offline_access/);
  assert.match(scope, /IMAP\.AccessAsUser\.All/);
  assert.match(scope, /SMTP\.Send/);
  assert.match(scope, /graph\.microsoft\.com\/Calendars\.Read/);
  const state = readState(url.searchParams.get('state')!)!;
  assert.equal(state.pv, 'microsoft');
  assert.equal(state.c, 'ios');
});

test('alte Google-Links ohne Anbieter im state gelten als Google', () => {
  const url = new URL(authUrl('google', user.id, 'web'));
  assert.equal(readState(url.searchParams.get('state')!)!.pv, 'google');
});

test('Microsoft: Code → Outlook-Postfach mit Preset, Code wird nur für Outlook eingelöst', async () => {
  const account = await finishConnect('microsoft', user.id, 'code-ms');
  const redeem = calls.at(-1)!;
  assert.equal(redeem.body.get('code'), 'code-ms');
  assert.ok(!redeem.body.get('scope')!.includes('graph'), 'Token-Anfrage nur für eine Ressource');
  assert.equal(account.user, 'mia@outlook.com');
  assert.equal(account.provider, 'outlook');
  assert.equal(account.host, 'outlook.office365.com');
  const pub = publicAccounts(user.id)[0] as Record<string, unknown>;
  assert.equal(pub.auth, 'microsoft');
  assert.equal(pub.calendar, true);
});

test('Microsoft: Kalender-Token über Graph, neues Refresh-Token wird gespeichert', async () => {
  const account = listAccounts(user.id)[0]!;
  assert.equal(await accessToken(account, user.id, 'calendar'), 'ms-access-graph');
  assert.match(calls.at(-1)!.body.get('scope')!, /graph\.microsoft\.com\/Calendars\.Read/);
  assert.equal(listAccounts(user.id)[0]!.oauth!.refreshToken, 'ms-refresh-2');
});

test('Häkchen für Mail weggelassen → kein Postfach, klare Meldung', async () => {
  saveAccounts(user.id, []);
  grantedScope = 'openid email offline_access';
  await assert.rejects(finishConnect('microsoft', user.id, 'code-ohne-mail'), MissingMailScope);
  assert.equal(listAccounts(user.id).length, 0);
  grantedScope = 'openid email offline_access https://outlook.office.com/IMAP.AccessAsUser.All';
});

test('Abo-Grenze gilt auch für die Klick-Anmeldung', async () => {
  saveAccounts(user.id, [{ id: 'a', provider: 'icloud', label: 'x', host: 'imap.mail.me.com', port: 993, user: 'x@icloud.com', pass: 'p' }]);
  await assert.rejects(finishConnect('microsoft', user.id, 'code-voll', 1), /höchstens 1 Postfächer/);
});

test('Google-Teilfreigabe: nur Mail erlaubt → kein Kalender', () => {
  const scopes = grantedScopes('google', { scope: 'openid email https://mail.google.com/' });
  assert.ok(!scopes.includes(PROVIDERS.google.calendarScope));
});
