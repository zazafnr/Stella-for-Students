// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
import { useEffect, useRef, useState } from 'react';
import { api, refreshMe, type Me } from '../../store.ts';
import { useT } from '../../i18n.ts';
import { Section, Toggle, useAction } from './ui.tsx';

type OAuthProvider = 'google' | 'microsoft';
interface Account {
  id: string; label: string; provider: string; user: string;
  auth?: OAuthProvider | 'password'; calendar?: boolean; missingMail?: boolean;
  lastError: string | null; checkedAt: string | null;
}
interface Detected { kind: 'google' | 'microsoft' | 'icloud' | 'imap'; oauth: boolean }

const isDesktop = 'stellaDesktop' in window;
const NAMES: Record<OAuthProvider, string> = { google: 'Google', microsoft: 'Microsoft' };

/** Google-Logo in den Originalfarben – Googles Vorgabe für Anmelde-Knöpfe */
function GoogleG() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

/** Microsoft-Logo (vier Quadrate) – Microsofts Vorgabe für Anmelde-Knöpfe */
function MicrosoftLogo() {
  return (
    <svg width="17" height="17" viewBox="0 0 21 21" aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" fill="#F25022" /><rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
      <rect x="1" y="11" width="9" height="9" fill="#00A4EF" /><rect x="11" y="11" width="9" height="9" fill="#FFB900" />
    </svg>
  );
}

/**
 * Postfächer verbinden – per Klick (Google, Microsoft), iCloud mit App-Passwort, andere Adressen mit Erkennung.
 * Niemand muss Server, Ports oder Ähnliches eintippen.
 */
export function Mail({ me }: { me: Me }) {
  const t = useT();
  const [run, view] = useAction();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [form, setForm] = useState<'icloud' | 'other' | null>(null);
  const [fields, setFields] = useState({ label: '', user: '', pass: '' });
  /** „Andere Adresse“: erst Adresse, dann (nur wenn nötig) Passwort */
  const [needsPassword, setNeedsPassword] = useState<null | { unavailable: boolean }>(null);
  const [waiting, setWaiting] = useState(false);
  const poll = useRef<number | null>(null);
  const autoTrash = me.settings.mailAutoTrash !== false;
  const can: Record<OAuthProvider, boolean> = { google: me.integrations.googleSignIn === true, microsoft: me.integrations.microsoftSignIn === true };
  const anyOAuth = can.google || can.microsoft;

  const load = () => api<Account[]>('/api/mail/accounts').then((a) => { setAccounts(a); return a; });
  useEffect(() => { void load().catch(() => {}); return () => { if (poll.current) clearInterval(poll.current); }; }, []);

  /** Anmeldung starten. PC-App: im normalen Browser (Google/Microsoft erlauben keine eingebetteten Fenster), dann hier warten. */
  async function connect(provider: OAuthProvider, email?: string) {
    const { url } = await api<{ url: string }>(`/api/oauth/${provider}/start`, { method: 'POST', json: { client: isDesktop ? 'desktop' : 'web', email } });
    if (!isDesktop) { location.href = url; return; }
    window.open(url, '_blank');
    setWaiting(true);
    const before = new Map(accounts.map((a) => [a.id, a.auth]));
    const started = Date.now();
    if (poll.current) clearInterval(poll.current);
    poll.current = window.setInterval(async () => {
      const now = await load().catch(() => null);
      const fresh = now?.find((a) => a.auth === provider && before.get(a.id) !== provider);
      if (fresh || Date.now() - started > 5 * 60_000) {
        clearInterval(poll.current!);
        poll.current = null;
        setWaiting(false);
        if (fresh) await refreshMe();
      }
    }, 3000);
  }
  const connectMsg = (p: OAuthProvider) => (isDesktop ? t('settings.mail.inBrowser') : t('settings.mail.toProvider', { provider: NAMES[p] }));

  function open(which: 'icloud' | 'other' | null) {
    setForm(which);
    setNeedsPassword(null);
    setFields({ label: '', user: '', pass: '' });
  }

  /** „Andere Adresse“, Schritt 1: Stella erkennt den Anbieter und lenkt um */
  async function detect() {
    const d = await api<Detected>('/api/mail/detect', { method: 'POST', json: { email: fields.user } });
    if ((d.kind === 'google' || d.kind === 'microsoft') && d.oauth) return connect(d.kind, fields.user);
    if (d.kind === 'icloud') { setForm('icloud'); return; }
    setNeedsPassword({ unavailable: d.kind === 'google' || d.kind === 'microsoft' });
  }

  async function save() {
    setAccounts(await api('/api/mail/accounts', { method: 'POST', json: { ...fields, provider: form === 'icloud' ? 'icloud' : 'other' } }));
    open(null);
    await refreshMe();
  }

  const authPill = (a: Account) => (a.auth === 'google' || a.auth === 'microsoft'
    ? `${NAMES[a.auth]}${a.calendar ? ` · ${t('settings.mail.withCalendar')}` : ''}`
    : a.provider === 'icloud' ? t('settings.mail.appPassword') : t('settings.mail.authPassword'));
  const oauthFor = (a: Account): OAuthProvider | null => (a.provider === 'gmail' ? 'google' : a.provider === 'outlook' ? 'microsoft' : null);

  return (
    <Section title={t('settings.email')}>
      <p className="muted">{t('settings.mail.intro')}</p>
      <Toggle label={t('settings.mail.autoTrash')} checked={autoTrash}
        onChange={(v) => run(async () => { await api('/api/settings', { method: 'PATCH', json: { mailAutoTrash: v } }); await refreshMe(); }, t('common.save'))} />

      {accounts.length > 0 && (
        <div className="shelf">
          {accounts.map((a) => {
            const p = oauthFor(a);
            const fix = p && can[p] && (a.auth !== p || a.lastError || a.missingMail);
            return (
              <div key={a.id} className="shelf-row">
                <span>
                  {a.provider === 'gmail' ? '📮' : a.provider === 'outlook' ? '📨' : a.provider === 'icloud' ? '☁️' : '✉️'} <strong>{a.label}</strong> <span className="muted">{a.user}</span>
                  <span className="pill gray" style={{ marginLeft: 6 }}>{authPill(a)}</span>
                  {a.missingMail ? <span className="error-text"> · {t('settings.mail.missingMail')}</span>
                    : a.lastError ? <span className="error-text"> · {a.lastError}</span> : a.checkedAt ? <span className="muted"> · ✓</span> : null}
                </span>
                <span className="row" style={{ gap: 6 }}>
                  {fix && (
                    <button type="button" className="link" onClick={() => run(() => connect(p, a.user), connectMsg(p))}>
                      {a.auth === p ? t('settings.mail.reconnect') : t('settings.mail.switchToOAuth')}
                    </button>
                  )}
                  <button type="button" className="link danger" aria-label={t('settings.mail.remove', { name: a.label })}
                    onClick={() => run(async () => setAccounts(await api(`/api/mail/accounts/${a.id}`, { method: 'DELETE' })), t('settings.mail.removed'))}>✕</button>
                </span>
              </div>
            );
          })}
        </div>
      )}

      <h3>{t('settings.mail.add')}</h3>
      <div className="connect-grid">
        {can.google && (
          <button type="button" className="btn-google" disabled={waiting} onClick={() => run(() => connect('google'), connectMsg('google'))}>
            <GoogleG />{t('settings.mail.google')}
          </button>
        )}
        {can.microsoft && (
          <button type="button" className="btn-google" disabled={waiting} onClick={() => run(() => connect('microsoft'), connectMsg('microsoft'))}>
            <MicrosoftLogo />{t('settings.mail.microsoft')}
          </button>
        )}
        <button type="button" className={form === 'icloud' ? 'btn' : 'btn secondary'} onClick={() => open(form === 'icloud' ? null : 'icloud')}>☁️ {t('settings.mail.icloud')}</button>
        <button type="button" className={form === 'other' ? 'btn' : 'btn secondary'} onClick={() => open(form === 'other' ? null : 'other')}>✉️ {t('settings.mail.other')}</button>
      </div>
      {waiting ? <p className="hint">{t('settings.mail.waiting')} {t('settings.mail.waitingHint')}</p>
        : anyOAuth && !form && <p className="muted small">{t('settings.mail.oneTap')}</p>}

      {form === 'icloud' && (
        <form className="form-grid two rise" onSubmit={(e) => { e.preventDefault(); void run(save, t('settings.mail.connected')); }}>
          <ol className="steps" style={{ gridColumn: '1 / -1' }}>
            <li>{t('settings.mail.icloudStep1')}</li>
            <li><a href="https://account.apple.com/account/manage" target="_blank" rel="noreferrer">{t('settings.mail.icloudStep2')}</a></li>
            <li>{t('settings.mail.icloudStep3')}</li>
          </ol>
          <label>{t('settings.mail.email')}<input type="email" required value={fields.user} onChange={(e) => setFields({ ...fields, user: e.target.value })} /></label>
          <label>{t('settings.mail.appPassword')}<input type="password" required autoComplete="off" placeholder="xxxx-xxxx-xxxx-xxxx" value={fields.pass} onChange={(e) => setFields({ ...fields, pass: e.target.value })} /></label>
          <label>{t('settings.mail.name')}<input placeholder={t('settings.mail.namePlaceholder')} value={fields.label} onChange={(e) => setFields({ ...fields, label: e.target.value })} /></label>
          <button type="submit" className="btn">{t('settings.mail.connect')}</button>
        </form>
      )}

      {form === 'other' && (
        <form className="form-grid two rise" onSubmit={(e) => {
          e.preventDefault();
          if (!needsPassword) void run(detect, '');
          else void run(save, t('settings.mail.connected'));
        }}>
          <p className="muted small" style={{ gridColumn: '1 / -1' }}>
            {needsPassword ? (needsPassword.unavailable ? t('settings.mail.unavailable') : t('settings.mail.otherPassword')) : t('settings.mail.otherHint')}
          </p>
          <label>{t('settings.mail.email')}<input type="email" required autoFocus value={fields.user} readOnly={!!needsPassword}
            onChange={(e) => setFields({ ...fields, user: e.target.value })} /></label>
          {needsPassword && (
            <>
              <label>{t('settings.mail.authPassword')}<input type="password" required autoComplete="off" autoFocus value={fields.pass} onChange={(e) => setFields({ ...fields, pass: e.target.value })} /></label>
              <label>{t('settings.mail.name')}<input placeholder={t('settings.mail.namePlaceholder')} value={fields.label} onChange={(e) => setFields({ ...fields, label: e.target.value })} /></label>
            </>
          )}
          <button type="submit" className="btn">{needsPassword ? t('settings.mail.connect') : t('settings.mail.continue')}</button>
        </form>
      )}
      {view}
    </Section>
  );
}
