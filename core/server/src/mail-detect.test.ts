// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectMail, parseAutoconfig, setMxLookup } from './mail-detect.ts';

const MX: Record<string, string[]> = {
  'schule.at': ['schule-at.mail.protection.outlook.com'],
  'firma.de': ['aspmx.l.google.com'],
  'kleinanbieter.at': ['mx.kleinanbieter.at'],
};
setMxLookup(async (d) => (MX[d] ?? []).map((exchange) => ({ exchange })));

const XML = `<clientConfig><emailProvider id="kleinanbieter.at">
<incomingServer type="pop3"><hostname>pop.kleinanbieter.at</hostname><port>995</port><socketType>SSL</socketType></incomingServer>
<incomingServer type="imap"><hostname>mail.kleinanbieter.at</hostname><port>993</port><socketType>SSL</socketType></incomingServer>
<outgoingServer type="smtp"><hostname>smtp.kleinanbieter.at</hostname><port>465</port><socketType>SSL</socketType></outgoingServer>
</emailProvider></clientConfig>`;
globalThis.fetch = (async (url: string) => (String(url).includes('autoconfig.thunderbird.net/v1.1/kleinanbieter.at')
  ? new Response(XML, { status: 200 }) : new Response('', { status: 404 }))) as typeof fetch;

test('bekannte Anbieter an der Endung', async () => {
  assert.equal((await detectMail('a@gmail.com')).kind, 'google');
  assert.equal((await detectMail('a@hotmail.de')).kind, 'microsoft');
  assert.equal((await detectMail('a@outlook.com')).kind, 'microsoft');
  assert.equal((await detectMail('a@icloud.com')).kind, 'icloud');
});

test('eigene Domains über den MX-Eintrag (Schule mit Microsoft 365, Firma mit Google Workspace)', async () => {
  assert.equal((await detectMail('lehrer@schule.at')).kind, 'microsoft');
  assert.equal((await detectMail('chef@firma.de')).kind, 'google');
});

test('sonst IMAP/SMTP aus der Thunderbird-Datenbank, notfalls geraten', async () => {
  const d = await detectMail('ich@kleinanbieter.at');
  assert.equal(d.kind, 'imap');
  assert.deepEqual(d.imap, { host: 'mail.kleinanbieter.at', port: 993, secure: true });
  assert.deepEqual(d.smtp, { host: 'smtp.kleinanbieter.at', port: 465, secure: true });
  const g = await detectMail('ich@unbekannt.example');
  assert.equal(g.imap!.host, 'imap.unbekannt.example');
});

test('Unsinn wird abgelehnt, unsichere Server ignoriert', async () => {
  await assert.rejects(detectMail('keine-adresse'));
  assert.equal(parseAutoconfig('<incomingServer type="imap"><hostname>x.at</hostname><port>143</port><socketType>plain</socketType></incomingServer>').imap, undefined);
});
