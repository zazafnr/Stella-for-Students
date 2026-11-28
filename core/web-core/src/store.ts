// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
// Lokaler Zustand + Offline-Logik.
// Alles wird im Gerät zwischengespeichert. Ohne Netz landen Nachrichten in einem Postausgang;
// Kurznotizen versteht die App trotzdem sofort (gleicher Parser wie der Server) und zeigt sie
// im Planer an. Sobald wieder Netz da ist, wird alles mit dem VPS abgeglichen.

import { useSyncExternalStore } from 'react';
import { appConfig } from './app.ts';
import {
  formatDateDe, interpret, t as translate, profileHas, profileIsLearner, profileIsSchool, todayIn, type ActionEntry, type ActionGroup, type ChatMessage, type ChatResponse, type Conversation, type Item, type PermissionLevel,
  type Locale, type SyncResponse, type Tone, type Feature, type UserProfile,
} from '@stella/shared';

export type BookProvider = 'digi4school' | 'scook';
export interface BookConfig { subject: string; provider: BookProvider; url: string; pageOffset?: number; pageUrlTemplate?: string }

export interface Me {
  id: string; name: string; email: string; timeZone: string; ingestUrl: string;
  /** der erste Nutzer ist 'owner' und sieht „Server“ in den Einstellungen */
  role?: 'owner' | 'user';
  /** zu welcher App das Konto gehört */
  edition?: 'life' | 'students';
  /** Adresse der App, zu der das Konto gehört */
  editionUrl?: string;
  /** Gastkonto aus der Traumwelt auf evolsior.com: läuft ab, wenige Nachrichten */
  guest?: { until: string; messages: number; left: number } | null;
  /** serverweite Funktions-Schalter (z. B. Finanzen ausgeblendet) */
  flags?: { finance?: boolean; freenotesUrl?: string | null; telegram?: boolean; studentsUrl?: string };
  settings: {
    eveningTime?: string; studyTime?: string; stepGoal?: number;
    books?: BookConfig[]; homeworkAutopilot?: boolean; mailAutoTrash?: boolean; tone?: Tone;
    permissions?: Partial<Record<ActionGroup, PermissionLevel>>;
    briefing?: string;
    weekPlan?: 'sunday' | 'off';
    profile?: UserProfile;
    onboarding?: 'pending' | 'done';
    locationPermission?: 'granted' | 'denied' | 'later';
    notify?: { freenotes?: boolean };
    notifyVia?: ('push' | 'telegram')[];
    news?: { enabled?: boolean; asked?: boolean };
    /** Sprache und Land (Paket 2) */
    locale?: Locale;
    country?: string;
  };
  integrations: {
    books: Record<BookProvider, { connected: boolean; cookies: boolean; email: string | null }>;
    webuntis: boolean;
    mailAccounts: number;
    handwritingFont: boolean;
    freeNotes?: boolean;
    googleSignIn?: boolean;
  };
}

interface OutboxEntry { clientId: string; text: string; createdAt: string; conversationId?: string | null }

interface State {
  token: string | null;
  me: Me | null;
  items: Record<string, Item>;
  messages: ChatMessage[];
  outbox: OutboxEntry[];
  lastSync: string | null;
  online: boolean;
  thinking: boolean;
  busyItems: string[];
  /** Aktionen und Vorschläge von Stella (für Karten mit Ja/Nein und „Rückgängig“) */
  actions: Record<string, ActionEntry>;
  /** der Chat, dessen Nachrichten `messages` zeigt */
  conversationId: string | null;
  /** true: ein älterer Chat wurde bewusst geöffnet – dann springt die Ansicht nicht von selbst auf den neuesten von heute */
  pinned: boolean;
  /** der neueste Chat von heute laut Server */
  current: string | null;
  conversations: Conversation[];
}

const STORAGE_KEY = `${appConfig().storagePrefix}-state-v1`;

function load(): State {
  const base: State = { token: null, me: null, items: {}, messages: [], outbox: [], lastSync: null, online: navigator.onLine, thinking: false, busyItems: [], actions: {}, conversationId: null, pinned: false, current: null, conversations: [] };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return { ...base, ...JSON.parse(raw), online: navigator.onLine, thinking: false };
  } catch { /* privater Modus o. Ä. */ }
  return base;
}

let state = load();
const listeners = new Set<() => void>();

function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  try {
    const { online, thinking, ...persist } = state;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...persist, messages: persist.messages.slice(-300) }));
  } catch { /* Speicher voll/gesperrt – App läuft trotzdem */ }
  listeners.forEach((l) => l());
}

export function useStore<T>(select: (s: State) => T): T {
  return useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => select(state));
}
export const getState = () => state;

// ---------- HTTP ----------

export class ApiError extends Error { constructor(public status: number, message: string, public data: Record<string, unknown> = {}) { super(message); } }

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  // welche App fragt: der Server prüft, ob das Konto zu dieser Edition gehört
  headers['X-Stella-Edition'] = appConfig().edition;
  if (init.json !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
  if (res.status === 401 && state.token) { logoutLocal(); throw new ApiError(401, 'Bitte neu anmelden.'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? `Fehler ${res.status}`, data as Record<string, unknown>);
  return data as T;
}

const isNetworkError = (err: unknown) => !(err instanceof ApiError);

// ---------- Anmeldung ----------

const deviceName = () => (/iPhone|iPad/.test(navigator.userAgent) ? 'iOS' : navigator.platform);

function startSession(token: string, user: Me) {
  set({ token, me: user, items: {}, messages: [], outbox: [], lastSync: null, actions: {}, conversationId: null, pinned: false, current: null, conversations: [] });
  return sync();
}

/** Anmelden oder registrieren. Bei einem neuen Konto (nicht das erste) schickt der Server erst einen Code per Mail: Ergebnis `{ needsVerification }`. */
/** Gast-Modus (?guest=1, z. B. im Handy der Traumwelt): Kurzzeit-Konto ohne Anmeldung */
export const guestRequested = () => { try { return new URLSearchParams(location.search).get('guest') === '1'; } catch { return false; } };
export async function startGuest(): Promise<void> {
  let timeZone = '';
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { /* egal */ }
  const r = await api<{ token: string; user: Me }>('/api/guest/start', { method: 'POST', json: { timeZone, locale: navigator.language } });
  await startSession(r.token, r.user);
}

export async function authenticate(mode: 'login' | 'register', body: Record<string, string>): Promise<{ needsVerification: true; email: string } | undefined> {
  const res = await api<{ token?: string; user?: Me; needsVerification?: boolean; email?: string; requestId?: string; deviceSecret?: string }>(`/api/auth/${mode}`, {
    method: 'POST', json: { ...body, device: deviceName(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  });
  if (res.needsVerification) {
    if (res.requestId && res.deviceSecret) pendingLogin.set({ requestId: res.requestId, deviceSecret: res.deviceSecret, email: res.email ?? body.email!, purpose: 'signup' });
    return { needsVerification: true, email: res.email ?? body.email! };
  }
  await startSession(res.token!, res.user!);
  return undefined;
}

// ---------- Anmelden mit Link aus der Mail (Paket 5a) ----------
// Beim Anfordern bekommt dieses Gerät ein Geheimnis (zusätzlich zum Cookie). Es wartet auf die Bestätigung und holt sich
// dann die Sitzung ab. Öffnet man den Link auf einem anderen Gerät, tippt man dort angezeigten Code hier ein.

export interface PendingLogin { requestId: string; deviceSecret: string; email: string; purpose: 'signup' | 'login' | 'reset' }
const PENDING_KEY = `${appConfig().storagePrefix}.pending`;

export const pendingLogin = {
  get(): PendingLogin | null {
    try { const v = JSON.parse(localStorage.getItem(PENDING_KEY) ?? 'null') as PendingLogin | null; return v?.requestId && v.deviceSecret ? v : null; } catch { return null; }
  },
  set(p: PendingLogin) { try { localStorage.setItem(PENDING_KEY, JSON.stringify(p)); } catch { /* ohne Speicher geht es ohne Neuladen */ } },
  clear() { try { localStorage.removeItem(PENDING_KEY); } catch { /* egal */ } },
};

/** „Mit E-Mail-Link anmelden“ bzw. „Passwort vergessen“ */
export async function requestLoginLink(email: string, purpose: 'login' | 'reset', locale: string): Promise<PendingLogin> {
  const r = await api<{ requestId: string; deviceSecret: string }>('/api/auth/link/request', { method: 'POST', json: { email, purpose, locale } });
  const p: PendingLogin = { requestId: r.requestId, deviceSecret: r.deviceSecret, email, purpose };
  pendingLogin.set(p);
  return p;
}

/** Wartendes Gerät: schon bestätigt? Gibt bei Erfolg den Zweck zurück (bei `reset` fehlt noch das neue Passwort). */
export async function claimLogin(p: PendingLogin): Promise<{ purpose: PendingLogin['purpose'] } | null> {
  const res = await api<{ pending?: boolean; token?: string; user?: Me; purpose?: PendingLogin['purpose'] }>('/api/auth/link/claim', { method: 'POST', json: { requestId: p.requestId, deviceSecret: p.deviceSecret, device: deviceName() } });
  if (res.pending || !res.token) return null;
  pendingLogin.clear();
  await startSession(res.token, res.user!);
  return { purpose: res.purpose ?? p.purpose };
}

/** Code vom Link auf einem anderen Gerät */
export async function submitLoginCode(p: PendingLogin | null, email: string, code: string): Promise<{ purpose: PendingLogin['purpose'] }> {
  const res = await api<{ token: string; user: Me; purpose: PendingLogin['purpose'] }>(p ? '/api/auth/link/code' : '/api/auth/verify',
    { method: 'POST', json: p ? { requestId: p.requestId, deviceSecret: p.deviceSecret, code, device: deviceName() } : { email, code, device: deviceName() } });
  pendingLogin.clear();
  await startSession(res.token, res.user);
  return { purpose: res.purpose ?? p?.purpose ?? 'signup' };
}

export async function verifyEmail(email: string, code: string) {
  return submitLoginCode(pendingLogin.get(), email, code);
}

export async function resendCode(email: string) {
  const r = await api<{ ok: boolean; requestId?: string; deviceSecret?: string }>('/api/auth/resend', { method: 'POST', json: { email } });
  if (r.requestId && r.deviceSecret) pendingLogin.set({ requestId: r.requestId, deviceSecret: r.deviceSecret, email, purpose: 'signup' });
  return r;
}

export const setNewPassword = (password: string) => api<{ ok: boolean }>('/api/me/password', { method: 'PUT', json: { password } });

/** Sieht dieses Profil die Funktion? (Ohne Profil wie bisher.) */
export const meHas = (me: Me | null, f: Feature) => profileHas(me?.settings.profile, f);
export const meIsSchool = (me: Me | null) => profileIsSchool(me?.settings.profile);
export const meIsLearner = (me: Me | null) => profileIsLearner(me?.settings.profile);

export function logoutLocal() {
  set({ token: null, me: null, items: {}, messages: [], outbox: [], lastSync: null, actions: {}, conversationId: null, pinned: false, current: null, conversations: [] });
}

export async function logout() {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  logoutLocal();
}

/** Diese Web-App ist das normale Stella; ein Students-Konto gehört in die andere App. */
export const APP_EDITION: 'life' | 'students' = appConfig().edition;

export async function refreshMe() {
  const me = await api<Me>('/api/me');
  if (me.edition && me.edition !== APP_EDITION) {
    // falsche Oberfläche (z. B. alter Token): abmelden, freundlicher Hinweis mit Link auf der Anmeldeseite
    const url = me.editionUrl ?? '';
    logoutLocal();
    throw new ApiError(409, 'This account belongs to Stella for Students.', { code: 'wrong_edition', edition: me.edition, url });
  }
  set({ me });
}

// ---------- Abgleich ----------

function mergeItems(items: Item[], dropLocal: string[] = []) {
  set((s) => {
    const next = { ...s.items };
    for (const id of dropLocal) delete next[id];
    for (const i of items) {
      if (i.deleted) delete next[i.id];
      else next[i.id] = i;
    }
    return { items: next };
  });
}

function mergeMessages(incoming: ChatMessage[]) {
  set((s) => {
    const byId = new Map(s.messages.map((m) => [m.id, m]));
    for (const m of incoming) {
      // lokale Platzhalter durch Server-Version ersetzen
      if (m.clientId) {
        byId.delete(`local-${m.clientId}`);
      }
      byId.set(m.id, m);
    }
    const messages = [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { messages };
  });
}

// In der PC-App (Electron) gibt es kein Web-Push: neue Stella-Nachrichten als Systemmitteilung zeigen
function notifyDesktop(incoming: ChatMessage[], firstSync: boolean) {
  const desktop = (window as { stellaDesktop?: { notify: (title: string, body: string) => void } }).stellaDesktop;
  if (!desktop || firstSync) return;
  const known = new Set(state.messages.map((m) => m.id));
  for (const m of incoming) {
    if (m.role === 'assistant' && !known.has(m.id) && (document.hidden || !document.hasFocus())) {
      desktop.notify('Stella', m.text.replace(/\*\*|_/g, '').slice(0, 180));
    }
  }
}

let syncing: Promise<void> | null = null;

export function sync(): Promise<void> {
  if (!state.token) return Promise.resolve();
  syncing ??= (async () => {
    try {
      await flushOutbox();
      const params = new URLSearchParams();
      if (state.lastSync) params.set('since', state.lastSync);
      if (state.conversationId) params.set('conversation', state.conversationId);
      const q = params.size ? `?${params}` : '';
      const res = await api<SyncResponse>(`/api/sync${q}`);
      const firstSync = !state.lastSync;
      notifyDesktop(res.messages, firstSync);
      if (firstSync) set({ items: {} });
      mergeItems(res.items);
      // anderer Chat als der gehaltene (erster Abgleich, Chat verschwunden): Ansicht ersetzen statt mischen
      const switched = (res.conversationId ?? null) !== state.conversationId;
      if (switched) set({ messages: [], conversationId: res.conversationId ?? null });
      mergeMessages(res.messages);
      if (switched && !firstSync && res.conversationId) {
        // der Abgleich lieferte nur Neues – den ganzen Chat nachladen
        const all = await api<ChatMessage[]>(`/api/conversations/${res.conversationId}/messages?limit=80`).catch(() => []);
        mergeMessages(all);
      }
      mergeActions(res.actions ?? [], firstSync);
      set({ lastSync: res.serverTime, online: true, busyItems: res.busyItems ?? [], current: res.current ?? null, conversations: res.conversations ?? state.conversations });
      // neuer Tag, nichts Älteres bewusst geöffnet → auf den neuesten Chat von heute wechseln
      if (!state.pinned && res.current && res.current !== state.conversationId) await openConversation(res.current);
    } catch (err) {
      if (isNetworkError(err)) set({ online: false });
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

async function flushOutbox() {
  for (const entry of [...state.outbox]) {
    let res: ChatResponse = { messages: [], items: [] };
    try {
      res = await api<ChatResponse>('/api/chat', { method: 'POST', json: { text: entry.text, clientId: entry.clientId, conversationId: entry.conversationId ?? null } });
    } catch (err) {
      if (isNetworkError(err)) throw err; // später nochmal
      // Server lehnt ab (z. B. leere Nachricht) → nicht ewig wiederholen
    }
    set((s) => ({
      outbox: s.outbox.filter((o) => o.clientId !== entry.clientId),
      messages: s.messages.filter((m) => m.id !== `local-reply-${entry.clientId}`),
    }));
    mergeItems(res.items, [`local-${entry.clientId}`]);
    mergeMessages(res.userMessage ? [res.userMessage, ...res.messages] : res.messages);
  }
}

// ---------- Chat ----------

export async function sendMessage(text: string, images: string[] = []) {
  if (images.length && !navigator.onLine) throw new Error('Fotos kann ich nur mit Internet annehmen.');
  const clientId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const local: ChatMessage = {
    id: `local-${clientId}`, clientId, role: 'user', text: text || '📸', attachments: [], createdAt, pending: true,
  };
  set((s) => ({ messages: [...s.messages, local] }));

  if (navigator.onLine) {
    set({ thinking: true });
    try {
      const res = await api<ChatResponse>('/api/chat', { method: 'POST', json: { text, clientId, images, conversationId: state.conversationId } });
      set((s) => ({ messages: s.messages.map((m) => (m.id === local.id ? { ...m, pending: false } : m)) }));
      if (res.conversationId && res.conversationId !== state.conversationId) set({ conversationId: res.conversationId, current: state.pinned ? state.current : res.conversationId });
      mergeItems(res.items);
      mergeMessages(res.userMessage ? [res.userMessage, ...res.messages] : res.messages);
      set({ online: true });
      return;
    } catch (err) {
      if (!isNetworkError(err) || images.length) {
        set((s) => ({ messages: s.messages.filter((m) => m.id !== local.id) }));
        throw err;
      }
    } finally {
      set({ thinking: false });
    }
  }
  queueOffline(text, clientId, createdAt);
}

// ---------- Sprachnachrichten ----------

type AudioResponse = ChatResponse & { transcript: string; audioId: string };

function finishAudio(localId: string, res: AudioResponse) {
  set((s) => ({ messages: s.messages.filter((m) => m.id !== localId) }));
  if (res.conversationId && res.conversationId !== state.conversationId) set({ conversationId: res.conversationId, current: state.pinned ? state.current : res.conversationId });
  mergeItems(res.items);
  mergeMessages(res.userMessage ? [res.userMessage, ...res.messages] : res.messages);
  set({ online: true });
}

/** Aufnahme schicken: Stella schreibt sie ab und behandelt den Text wie eine getippte Nachricht. */
export async function sendAudio(blob: Blob, seconds: number) {
  if (!navigator.onLine) throw new Error('Sprachnachrichten brauche ich mit Internet – tipp es kurz oder versuch es gleich nochmal.');
  const clientId = crypto.randomUUID();
  const local: ChatMessage = { id: `local-${clientId}`, clientId, role: 'user', text: '🎤 Sprachnachricht …', attachments: [], createdAt: new Date().toISOString(), pending: true };
  set((s) => ({ messages: [...s.messages, local], thinking: true }));
  try {
    const q = new URLSearchParams({ clientId, duration: String(seconds) });
    if (state.conversationId) q.set('conversationId', state.conversationId);
    finishAudio(local.id, await api<AudioResponse>(`/api/chat/audio?${q}`, { method: 'POST', body: blob, headers: { 'Content-Type': blob.type || 'audio/webm' } }));
  } catch (err) {
    const audioId = err instanceof ApiError ? (err.data.audioId as string | undefined) : undefined;
    if (audioId) {
      // Abschreiben ging nicht, die Aufnahme liegt aber auf dem Server → Nachricht bleibt mit „Nochmal versuchen“ stehen
      set((s) => ({ messages: s.messages.map((m) => (m.id === local.id ? { ...m, pending: false, text: '🎤 Sprachnachricht – nicht abgeschrieben', failedAudioId: audioId } : m)) }));
    } else {
      set((s) => ({ messages: s.messages.filter((m) => m.id !== local.id) }));
    }
    throw err;
  } finally {
    set({ thinking: false });
  }
}

/** „Nochmal versuchen“: die gespeicherte Aufnahme erneut abschreiben lassen. */
export async function retryAudio(localId: string) {
  const msg = state.messages.find((m) => m.id === localId);
  if (!msg?.failedAudioId) return;
  set({ thinking: true });
  try {
    finishAudio(localId, await api<AudioResponse>('/api/chat/audio/retry', {
      method: 'POST', json: { audioId: msg.failedAudioId, clientId: msg.clientId, conversationId: state.conversationId },
    }));
  } finally {
    set({ thinking: false });
  }
}

/** Aufnahme (mit Login) holen, zum Abspielen */
export async function fetchFileUrl(id: string): Promise<string> {
  const r = await fetch(`/api/files/${id}`, { headers: { Authorization: `Bearer ${state.token}` } });
  if (!r.ok) throw new Error('Aufnahme nicht verfügbar');
  return URL.createObjectURL(await r.blob());
}

function queueOffline(text: string, clientId: string, createdAt: string) {
  const tz = state.me?.timeZone ?? 'Europe/Vienna';
  const today = todayIn(tz);
  const intent = interpret(text, today, '12:00', { locale: state.me?.settings.locale ?? 'en' });
  let reply = translate(state.me?.settings.locale ?? 'en', 'chat.offlineSaved');
  let localItem: Item | null = null;
  if (intent?.type === 'create' && intent.entry.due) {
    const e = intent.entry;
    localItem = {
      id: `local-${clientId}`, kind: e.kind, subject: e.subject, title: e.title, detail: e.detail || null, notes: null,
      page: e.page, exercises: e.exercises, due: e.due, time: e.time, status: 'open', material: null, parentId: null,
      attachments: [], updatedAt: createdAt, deleted: false,
    };
    reply = `📴 Offline notiert: **${e.title}**${e.detail ? ` – ${e.detail}` : ''}, ${formatDateDe(e.due!, today)} – ` +
      'Erinnerungen & Lernplan richte ich ein, sobald du wieder online bist.';
  }
  const replyMsg: ChatMessage = {
    id: `local-reply-${clientId}`, clientId: null, role: 'assistant', text: reply, attachments: [],
    createdAt: new Date(Date.parse(createdAt) + 1).toISOString(), pending: true,
  };
  set((s) => ({
    outbox: [...s.outbox, { clientId, text, createdAt, conversationId: s.conversationId }],
    messages: [...s.messages, replyMsg],
    items: localItem ? { ...s.items, [localItem.id]: localItem } : s.items,
    online: false,
  }));
}

// ---------- Chats ----------

/** Einen Chat zeigen (alter Chat: lesbar und fortsetzbar). Der neueste von heute folgt wieder dem Server. */
export async function openConversation(id: string) {
  const messages = await api<ChatMessage[]>(`/api/conversations/${id}/messages?limit=80`);
  set((s) => ({ conversationId: id, pinned: id !== s.current, messages }));
}

/** „Neuer Chat“: ein leerer Chat von heute (ein schon leerer wird wiederverwendet). */
export async function newConversation() {
  const r = await api<{ id: string; conversations: Conversation[] }>('/api/conversations', { method: 'POST' });
  set({ conversationId: r.id, pinned: false, current: r.id, messages: [], conversations: r.conversations });
}

// ---------- Aktionen: Ja / Nein / Rückgängig ----------

function mergeActions(list: ActionEntry[], replace = false) {
  if (!list.length && !replace) return;
  set((s) => {
    const next = replace ? {} as Record<string, ActionEntry> : { ...s.actions };
    for (const a of list) next[a.id] = a;
    return { actions: next };
  });
}

/** Vorschlag annehmen/ablehnen oder etwas rückgängig machen */
export async function decideAction(id: string, decision: 'approve' | 'reject' | 'undo') {
  const res = await api<{ action: ActionEntry; items: Item[] }>(`/api/actions/${id}/${decision}`, { method: 'POST' });
  mergeActions([res.action]);
  mergeItems(res.items);
  void sync();
  return res.action;
}

// ---------- Planer ----------

export async function patchItem(id: string, patch: Partial<Item>) {
  const prev = state.items[id];
  if (prev) mergeItems([{ ...prev, ...patch }]);
  try {
    mergeItems([await api<Item>(`/api/items/${id}`, { method: 'PATCH', json: patch })]);
  } catch (err) {
    if (prev) mergeItems([prev]);
    throw err;
  }
}

export async function deleteItem(id: string) {
  const prev = state.items[id];
  mergeItems([], [id]);
  try {
    await api(`/api/items/${id}`, { method: 'DELETE' });
  } catch (err) {
    if (prev) mergeItems([prev]);
    throw err;
  }
}

// ---------- Hintergrund ----------

let started = false;
export function startBackgroundSync() {
  if (started) { void sync(); return; }
  started = true;
  const onOnline = () => { set({ online: true }); void sync(); };
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', () => set({ online: false }));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void sync(); });
  navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data === 'sync') void sync(); });
  setInterval(() => { if (!document.hidden) void sync(); }, 20_000);
  void sync();
}

/** Foto verkleinern (max. 2000 px, JPEG) – spart Datenvolumen, reicht zum Lesen der Aufgabe. */
export async function compressImage(file: File, maxSide = 2000): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL('image/jpeg', 0.85);
}
