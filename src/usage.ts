// Normalizes /api/ide/usage and /v1/usage + /v1/balance into one view model. Pure.
import type { UiUsage } from "./protocol";

export interface UsageWindow {
  /** 0–100 */
  usedPercent: number;
  /** ISO time the window frees up (null when nothing was used) */
  resetsAt?: string;
}

export interface PlanUsage {
  fiveHour: UsageWindow;
  week: UsageWindow;
}

type RawWindow = { used_percent?: number; resets_at?: string | null } | null | undefined;
export type RawPlanUsage = { five_hour?: RawWindow; week?: RawWindow } | null | undefined;

export function parsePlanUsage(u: RawPlanUsage): PlanUsage | undefined {
  if (!u) return undefined;
  const w = (x: RawWindow): UsageWindow => ({ usedPercent: Math.max(0, Math.min(100, Number(x?.used_percent ?? 0) || 0)), resetsAt: x?.resets_at ?? undefined });
  return { fiveHour: w(u.five_hour), week: w(u.week) };
}


export interface IdeUsageResponse {
  days?: number;
  /** "subscription" (0.4+) or "api_wallet" (servers before it) */
  billing?: string;
  plan?: { name?: string } | null;
  usage?: RawPlanUsage;
  wallet?: { balance?: number };
  low_balance?: boolean;
  totals?: { requests?: number; input_tokens?: number; output_tokens?: number; cost?: number };
  data?: { date: string; model: string; kind?: string; requests?: number; input_tokens?: number; output_tokens?: number; cost?: number }[];
}

export interface V1UsageResponse {
  currency?: string;
  data?: { date: string; model: string; requests?: number; input_tokens?: number; output_tokens?: number; cost?: number }[];
}

type Row = { date: string; model: string; requests?: number; input_tokens?: number; output_tokens?: number; amount: number };

function lastDays(days: number, today = new Date()): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i));
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

function aggregate(rows: Row[], days: number, today?: Date): Pick<UiUsage, "daily" | "byModel" | "totals"> {
  const byDay = new Map<string, { amount: number; requests: number }>();
  const byModel = new Map<string, UiUsage["byModel"][number]>();
  const totals = { requests: 0, inputTokens: 0, outputTokens: 0, amount: 0 };
  for (const r of rows) {
    const day = r.date.slice(0, 10);
    const d = byDay.get(day) ?? { amount: 0, requests: 0 };
    d.amount += r.amount;
    d.requests += r.requests ?? 0;
    byDay.set(day, d);
    const m = byModel.get(r.model) ?? { model: r.model, requests: 0, inputTokens: 0, outputTokens: 0, amount: 0 };
    m.requests += r.requests ?? 0;
    m.inputTokens += r.input_tokens ?? 0;
    m.outputTokens += r.output_tokens ?? 0;
    m.amount += r.amount;
    byModel.set(r.model, m);
    totals.requests += r.requests ?? 0;
    totals.inputTokens += r.input_tokens ?? 0;
    totals.outputTokens += r.output_tokens ?? 0;
    totals.amount += r.amount;
  }
  const keys = lastDays(days, today);
  for (const k of byDay.keys()) if (!keys.includes(k)) keys.push(k);
  keys.sort();
  return {
    daily: keys.slice(-days).map((date) => ({ date, ...(byDay.get(date) ?? { amount: 0, requests: 0 }) })),
    byModel: [...byModel.values()].sort((a, b) => b.amount - a.amount || b.requests - a.requests),
    totals,
  };
}

export function normalizeIdeUsage(r: IdeUsageResponse, days: number, today?: Date): UiUsage {
  if (r.billing === "subscription") {
    // the subscription is never shown in money: the chart and table count requests
    const agg = aggregate((r.data ?? []).map((x) => ({ ...x, amount: x.requests ?? 0 })), r.days ?? days, today);
    const windows = parsePlanUsage(r.usage);
    return {
      mode: "account",
      unit: "درخواست",
      days: r.days ?? days,
      plan: r.plan?.name,
      windows,
      low: !!windows && Math.max(windows.fiveHour.usedPercent, windows.week.usedPercent) >= 90,
      ...agg,
    };
  }
  const agg = aggregate((r.data ?? []).map((x) => ({ ...x, amount: x.cost ?? 0 })), r.days ?? days, today);
  const t = r.totals;
  const balance = r.wallet?.balance;
  return {
    mode: "account",
    unit: "تومان",
    days: r.days ?? days,
    balance,
    low: r.low_balance ?? (balance != null && balance <= 0),
    ...agg,
    totals: t ? { requests: t.requests ?? agg.totals.requests, inputTokens: t.input_tokens ?? agg.totals.inputTokens, outputTokens: t.output_tokens ?? agg.totals.outputTokens, amount: t.cost ?? agg.totals.amount } : agg.totals,
  };
}

export function normalizeV1Usage(r: V1UsageResponse, balance: { balance?: number; min_required?: number } | undefined, days: number, today?: Date): UiUsage {
  return {
    mode: "apikey",
    unit: "تومان",
    days,
    balance: balance?.balance,
    low: balance?.balance != null && (balance.balance <= 0 || (balance.min_required != null && balance.balance < balance.min_required)),
    ...aggregate((r.data ?? []).map((x) => ({ ...x, amount: x.cost ?? 0 })), days, today),
  };
}
