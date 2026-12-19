// Context-window bookkeeping, compaction splitting and reasoning-effort mapping. Pure, unit-tested.

export const CHARS_PER_TOKEN = 3.5;
/** used when the catalog does not report a context window */
export const DEFAULT_CONTEXT_WINDOW = 128_000;
/**
 * Default compaction ceiling (~126 KB UTF-8): keeps requests well below the ~168 KB upstream relay prompt
 * buffer where tail truncation begins, while auto-compacting smoothly at 80% (~28.8K tokens / ~100 KB).
 */
export const DEFAULT_COMPACT_AT = 36_000;
export const WARN_RATIO = 0.8;
/** auto-compact runs a little before the window is full, so the summarising request itself still fits */
export const AUTO_COMPACT_RATIO = 0.8;
/** share of the window the conversation may use; the rest is headroom for the model's reply */
export const BUDGET_RATIO = 0.9;
export const TOOL_RESULT_LIMIT = 20_000;

/**
 * UTF-8 byte-aware token estimate: ASCII averages ~3.5 bytes/token, while multi-byte Persian/Arabic characters
 * take 2+ UTF-8 bytes and tokenize ~2× denser per UTF-16 code unit.
 */
export function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
  }
  return Math.ceil(bytes / CHARS_PER_TOKEN);
}

interface MessageLike {
  content?: string | null;
  images?: string[];
  tool_calls?: { function: { name: string; arguments: string } }[];
}

/** rough cost of one attached image (vision models bill ~1–1.6K tokens per screenshot) */
export const IMAGE_TOKENS = 1500;

/** ≈ tokens of an OpenAI-style message list (content + tool-call arguments + small per-message overhead). */
export function estimateMessages(messages: MessageLike[]): number {
  let n = 0;
  for (const m of messages) {
    n += 4 + estimateTokens(m.content) + (m.images?.length ?? 0) * IMAGE_TOKENS;
    for (const c of m.tool_calls ?? []) n += 8 + estimateTokens(c.function.name) + estimateTokens(c.function.arguments);
  }
  return n;
}

/** Truncate a tool result for the model, keeping head and tail. */
export function truncateResult(text: string, limit = TOOL_RESULT_LIMIT): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.75);
  const tail = limit - head;
  return `${text.slice(0, head)}\n… [truncated ${text.length - limit} characters] …\n${text.slice(text.length - tail)}`;
}

export interface CompactionItem {
  role: string;
  /** marker / failed / in-progress entries are skipped as boundaries */
  skip?: boolean;
}

/**
 * Index where the verbatim tail starts: everything before it is summarized.
 * Keeps the last `keep` messages, moving the boundary back (at most `slack` steps) to a user message when possible.
 * Never splits *after* the latest real user prompt when there are prior turns to summarize — otherwise an agent
 * turn with many tool rounds would swallow the user's active question into the background summary.
 * Returns 0 when there is nothing worth compacting.
 */
export function compactionSplit(items: CompactionItem[], keep = 4, slack = 4): number {
  let start = items.length - keep;
  if (start <= 0) return 0;

  let lastUser = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].role === "user" && !items[i].skip) {
      lastUser = i;
      break;
    }
  }
  const hasPriorTurns = lastUser > 1 || (lastUser === 1 && items[0].role !== "summary");
  if (hasPriorTurns && start > lastUser) {
    start = lastUser;
  }

  for (let i = start; i >= Math.max(1, start - slack); i--) {
    if (items[i].role === "user" && !items[i].skip) return i;
  }
  // no user message nearby: an assistant boundary is still valid (summary goes in as a user message)
  while (start < items.length && items[start].skip) start++;
  return start >= items.length ? 0 : start;
}

/**
 * Tokens the conversation may take: the window minus the room the reply needs. The reply is capped at
 * `maxOutput` but models also reserve a slice of the window for it, so never let the prompt fill past BUDGET_RATIO.
 */
export function contextBudget(window: number, maxOutput: number, limit = 0): number {
  const reserve = Math.max(1024, Math.min(maxOutput, Math.floor(window / 4)));
  const room = Math.max(1024, Math.floor(window * BUDGET_RATIO) - reserve);
  // a model with a 1M window is not worth filling to the brim: past this cap the answer gets slower and
  // pricier without getting better, so the user can set a smaller budget (0 = use the whole window)
  return limit > 0 ? Math.min(room, Math.max(1024, limit)) : room;
}

/**
 * Token threshold at which auto-compaction triggers: AUTO_COMPACT_RATIO of the usable budget (honouring both
 * the model's actual context window and the user's `compactAt` ceiling so smaller 128K/200K models always
 * compact before `buildMessages` drops turns or the server rejects the prompt).
 */
export function autoCompactThreshold(window: number, maxOutput: number, limit = 0): number {
  return Math.floor(contextBudget(window, maxOutput, limit) * AUTO_COMPACT_RATIO);
}

/** Drop the oldest entries until the estimate fits `budget`; never drops the last `minKeep`. Returns the start index. */
export function fitToBudget(sizes: number[], budget: number, minKeep = 2): number {
  let total = sizes.reduce((a, b) => a + b, 0);
  let start = 0;
  while (total > budget && start < sizes.length - minKeep) total -= sizes[start++];
  return start;
}

export function contextWarning(used: number, window: number): "ok" | "warn" | "full" {
  const r = used / Math.max(1, window);
  return r >= 1 ? "full" : r >= WARN_RATIO ? "warn" : "ok";
}

// ------------------------------------------------------------------ reasoning effort

import type { Effort } from "./protocol";

export type { Effort };
export const EFFORTS: Effort[] = ["auto", "low", "medium", "high", "xhigh"];
export const EFFORT_LABELS: Record<Effort, string> = { auto: "خودکار", low: "کم", medium: "متوسط", high: "زیاد", xhigh: "خیلی زیاد" };

const EFFORT_ALIASES: Record<string, Effort> = {
  auto: "auto", default: "auto", خودکار: "auto",
  low: "low", کم: "low",
  medium: "medium", med: "medium", متوسط: "medium",
  high: "high", زیاد: "high",
  xhigh: "xhigh", "x-high": "xhigh", "extra-high": "xhigh", extrahigh: "xhigh", max: "xhigh", "خیلی زیاد": "xhigh",
};

/** Parse user input (`/effort high`, "Extra-high", "زیاد") into an effort level. */
export function parseEffort(input: string | undefined): Effort | undefined {
  const t = (input ?? "").trim().toLowerCase();
  if (!t) return undefined;
  return EFFORT_ALIASES[t] ?? EFFORT_ALIASES[t.replace(/[\s_-]+/g, "")];
}

/** Value for the request's `reasoning_effort`, or undefined to omit it (Auto, or the model can't reason). */
export function reasoningEffortParam(effort: Effort | undefined, capabilities: string[] | undefined): string | undefined {
  if (!effort || effort === "auto") return undefined;
  if (capabilities && !capabilities.includes("reasoning")) return undefined;
  return effort;
}
