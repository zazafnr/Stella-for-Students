// Kern-Spiegel – nicht hier ändern, Änderungen in Stella-Life-Assistent
// Abos und Limits. Startwerte stehen hier; der Owner kann sie ohne Deploy überschreiben (Einstellungen / Firmen-Dashboard).
// Keine Punkte, Serien oder Abzeichen – nur Grenzen und Funktionen.
//
// Nutzungsbudget (seit 12.2026): Statt fester Nachrichten-Zahlen hat jedes Abo ein KI-Budget pro Woche in echten Kosten.
// Kund:innen sehen nur „diese Woche genutzt: x %“. Das Budget ist höchstens die Hälfte vom Netto des Abos
// (nach Umsatzsteuer und Stripe, vom günstigeren Jahresabo) – so bleibt jedes bezahlte Abo im Plus, auch bei 100 % Nutzung.

import type { Edition } from './types.ts';

export const PLAN_IDS = ['free', 'plus', 'pro', 'max'] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export const isPlanId = (v: unknown): v is PlanId => typeof v === 'string' && (PLAN_IDS as readonly string[]).includes(v);

export interface PlanLimits {
  /**
   * KI-Budget pro Woche in Mikro-Dollar (1 000 000 = 1 $). 0 = automatisch aus dem Preis (`weeklyBudgetMicroUsd`).
   * Der Owner kann es je Abo überschreiben. Kurznotizen, Planer und Erinnerungen ohne KI zählen nicht.
   */
  weeklyBudgetMicroUsd: number;
  /** Free: Profi-Aufgaben nur zum Lösen von Hausübungen */
  proTasksHomeworkOnly: boolean;
  /** Verbundene Postfächer (999 = unbegrenzt) */
  mailboxes: number;
  /** Meldungen im Morgen-Briefing */
  newsCount: number;
  newsFavorites: boolean;
  /** Bildschirmzeit-Ziele (iOS) */
  screenTime: boolean;
  /** Reservieren und Verfügbarkeit mit Websuche (zählt als Profi-Aufgabe) */
  webTasks: boolean;
  /** Vorrang bei Last, neue Funktionen früher */
  priority: boolean;
  /** Stella for Students: Lernkarten (0 = es gibt die Funktion in diesem Abo/dieser Edition nicht). Die Menge begrenzt das Budget. */
  flashcardsPerMonth: number;
  /** Stella for Students: Mitschriften aus Fotos (0 = nicht enthalten). Die Menge begrenzt das Budget. */
  notesPerMonth: number;
}

export interface Plan {
  id: PlanId;
  /** Preis pro Monat in Euro-Cent */
  priceCents: number;
  limits: PlanLimits;
}

export const UNLIMITED = 999;

/** Pläne je Edition. Stella (life): 0 · 8 · 15 · 35 €. Stella for Students: 0 · 5 · 9 · 19 € (Vorschlag, bis der Betreiber andere Preise setzt). */
export const PLANS_BY_EDITION: Record<Edition, Record<PlanId, Plan>> = {
  life: {
    free: { id: 'free', priceCents: 0, limits: { weeklyBudgetMicroUsd: 0, proTasksHomeworkOnly: true, mailboxes: 1, newsCount: 3, newsFavorites: false, screenTime: false, webTasks: false, priority: false, flashcardsPerMonth: 0, notesPerMonth: 0 } },
    plus: { id: 'plus', priceCents: 800, limits: { weeklyBudgetMicroUsd: 0, proTasksHomeworkOnly: false, mailboxes: 2, newsCount: 8, newsFavorites: false, screenTime: true, webTasks: true, priority: false, flashcardsPerMonth: 0, notesPerMonth: 0 } },
    pro: { id: 'pro', priceCents: 1500, limits: { weeklyBudgetMicroUsd: 0, proTasksHomeworkOnly: false, mailboxes: 4, newsCount: 8, newsFavorites: true, screenTime: true, webTasks: true, priority: false, flashcardsPerMonth: 0, notesPerMonth: 0 } },
    max: { id: 'max', priceCents: 3500, limits: { weeklyBudgetMicroUsd: 0, proTasksHomeworkOnly: false, mailboxes: UNLIMITED, newsCount: 8, newsFavorites: true, screenTime: true, webTasks: true, priority: true, flashcardsPerMonth: 0, notesPerMonth: 0 } },
  },
  students: {
    // Hausübungen lösen (HÜ-Autopilot) geht auch im Free-Abo: proTasksHomeworkOnly
    free: { id: 'free', priceCents: 0, limits: { weeklyBudgetMicroUsd: 0, proTasksHomeworkOnly: true, mailboxes: 1, newsCount: 3, newsFavorites: false, screenTime: false, webTasks: false, priority: false, flashcardsPerMonth: 2, notesPerMonth: 1 } },
    plus: { id: 'plus', priceCents: 500, limits: { weeklyBudgetMicroUsd: 0, proTasksHomeworkOnly: false, mailboxes: 2, newsCount: 8, newsFavorites: false, screenTime: true, webTasks: true, priority: false, flashcardsPerMonth: 15, notesPerMonth: 8 } },
    pro: { id: 'pro', priceCents: 900, limits: { weeklyBudgetMicroUsd: 0, proTasksHomeworkOnly: false, mailboxes: 4, newsCount: 8, newsFavorites: true, screenTime: true, webTasks: true, priority: false, flashcardsPerMonth: 50, notesPerMonth: 25 } },
    max: { id: 'max', priceCents: 1900, limits: { weeklyBudgetMicroUsd: 0, proTasksHomeworkOnly: false, mailboxes: UNLIMITED, newsCount: 8, newsFavorites: true, screenTime: true, webTasks: true, priority: true, flashcardsPerMonth: 200, notesPerMonth: 100 } },
  },
};
/** Pläne des normalen Stella (Standard, wenn keine Edition genannt wird) */
export const PLANS: Record<PlanId, Plan> = PLANS_BY_EDITION.life;

/** Überschreibungen (Teil der Limits je Abo) über die Startwerte legen */
export type PlanOverrides = Partial<Record<PlanId, Partial<PlanLimits> & { priceCents?: number }>>;

export function effectivePlan(id: PlanId, overrides: PlanOverrides = {}, edition: Edition = 'life'): Plan {
  const base = PLANS_BY_EDITION[edition][id];
  const o = overrides[id] ?? {};
  const { priceCents, ...limits } = o;
  return { id, priceCents: priceCents ?? base.priceCents, limits: { ...base.limits, ...limits } };
}

// ---------- Nutzungsbudget ----------

/** Anteil vom Netto, der höchstens für KI ausgegeben wird (Rest = Marge) */
export const BUDGET_SHARE = 0.5;
/** Wochen pro Monat (aufgerundet, damit vier volle Wochen plus Rest sicher hineinpassen) */
export const WEEKS_PER_MONTH = 4.43;
/** Umsatzsteuer, mit der gerechnet wird (Österreich; für Kleinunternehmer:innen wäre es weniger – so ist es vorsichtig) */
export const VAT_RATE = 0.2;
/** Stripe-Gebühr je Zahlung: 2,7 % + 25 Cent (vorsichtig für Karten aus dem EWR) */
export const STRIPE_FEE = { share: 0.027, fixedCents: 25 };
/** Free-Abo: kleines festes Wochenbudget in Euro-Cent (≈ 35 kurze Nachrichten mit Haiku) */
export const FREE_WEEKLY_BUDGET_CENTS = 6;
/** Tagesbremse: höchstens dieser Teil des Wochenbudgets an einem Tag */
export const DAILY_SHARE = 1 / 3;

const netOfPayment = (grossCents: number) => grossCents / (1 + VAT_RATE) - (grossCents * STRIPE_FEE.share + STRIPE_FEE.fixedCents);

/** Netto pro Monat in Euro-Cent: das Günstigere aus Monatsabo und Jahresabo (10 Monatspreise ÷ 12) */
export function netMonthlyCents(plan: Plan): number {
  if (!plan.priceCents) return 0;
  return Math.max(0, Math.min(netOfPayment(plan.priceCents), netOfPayment(yearlyPriceCents(plan)) / 12));
}

/** KI-Budget pro Woche in Mikro-Dollar. `eurPerUsd`: Umrechnung (Server-Einstellung). */
export function weeklyBudgetMicroUsd(plan: Plan, eurPerUsd = 0.92): number {
  if (plan.limits.weeklyBudgetMicroUsd > 0) return plan.limits.weeklyBudgetMicroUsd;
  const cents = plan.priceCents ? (netMonthlyCents(plan) * BUDGET_SHARE) / WEEKS_PER_MONTH : FREE_WEEKLY_BUDGET_CENTS;
  return Math.round(((cents / 100) / eurPerUsd) * 1e6);
}

/** Vergleichsstufe für „ca. N× so viel Nutzung wie …“ (wie bei Anthropic): Pro und Max messen sich an Plus; Plus zeigt nur seine Funktionen */
export const COMPARE_BASE: Record<PlanId, PlanId | null> = { free: null, plus: null, pro: 'plus', max: 'plus' };

/** Wie viel mehr Nutzung als die Vergleichsstufe (ganze Zahl, mindestens 1; `roundUp` für den Abo-Vergleich: Stella Max ≈ 4,4 → 5×). Ohne genaue Zahlen – die sehen Kund:innen nie. */
export function usageFactor(plan: Plan, base: Plan, eurPerUsd = 0.92, roundUp = false): number {
  return Math.max(1, (roundUp ? Math.ceil : Math.round)(weeklyBudgetMicroUsd(plan, eurPerUsd) / Math.max(1, weeklyBudgetMicroUsd(base, eurPerUsd)) - (roundUp ? 0.05 : 0)));
}

/** Für den Abo-Vergleich: je Abo die Vergleichsstufe und der Faktor (Free: null) */
export function usageComparison(plans: Plan[], eurPerUsd = 0.92): Record<string, { base: PlanId; factor: number } | null> {
  const out: Record<string, { base: PlanId; factor: number } | null> = {};
  for (const p of plans) {
    const baseId = COMPARE_BASE[p.id];
    const base = baseId && plans.find((x) => x.id === baseId);
    out[p.id] = base ? { base: base.id, factor: usageFactor(p, base, eurPerUsd, true) } : null;
  }
  return out;
}

/** Funktionen eines Abos als Liste (für die Vergleichstabelle) */
export function planFeatures(plan: Plan): string[] {
  const l = plan.limits;
  const out = [`budget:${weeklyBudgetMicroUsd(plan)}`, `pro_tasks${l.proTasksHomeworkOnly ? ':homework' : ''}`, `mailboxes:${l.mailboxes}`, `news:${l.newsCount}${l.newsFavorites ? ':favorites' : ''}`, 'telegram', 'weather'];
  if (l.screenTime) out.push('screen_time');
  if (l.webTasks) out.push('web_tasks');
  if (l.priority) out.push('priority');
  if (l.flashcardsPerMonth) out.push('flashcards');
  if (l.notesPerMonth) out.push('notes');
  return out;
}

/** Jahresabo: zwei Monate gratis */
export const yearlyPriceCents = (plan: Plan) => plan.priceCents * 10;
