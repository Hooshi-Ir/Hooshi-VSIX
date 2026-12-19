import { config } from "./config";
import { describeNetworkError, errorChain } from "./net";

/** how many times a "too many requests in flight" refusal is retried before it becomes an error */
const BUSY_RETRIES = 4;
/** connection attempts before a request counts as failed (dropped connections, timeouts) */
const CONNECT_ATTEMPTS = 3;
const CONNECT_BACKOFF_MS = 700;
/** attempts of a chat stream that failed before any text arrived (rate limit, overloaded upstream, dropped connection) */
const STREAM_ATTEMPTS = 7;
function streamDelay(attempt: number, error?: unknown): number {
  const backoff = Math.min(30000, 1000 * 2 ** (attempt - 1));
  const minimum = error instanceof HooshiError ? error.retryAfterMs : 0;
  return Math.round(Math.max(minimum, backoff * (0.5 + Math.random())) + Math.random() * 500);
}

function retryAfter(res: Response): number {
  const value = res.headers.get("Retry-After");
  if (!value) return 0;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/** A failure worth trying again: no answer from the model yet (network, overload, rate limit). */
function isTransient(e: unknown): boolean {
  if (!(e instanceof HooshiError)) return true;
  if (e.code === "context_too_long") return false;
  return e.code === "network" || e.status === 429 || e.status >= 500;
}
import type { UiUsage } from "./protocol";
import { readSse } from "./sse";
import { IdeUsageResponse, normalizeIdeUsage, normalizeV1Usage, parsePlanUsage, PlanUsage, RawPlanUsage, UsageWindow, V1UsageResponse } from "./usage";
export { parsePlanUsage } from "./usage";
export type { PlanUsage, RawPlanUsage, UsageWindow } from "./usage";
import { ToolCall, ToolCallAccumulator, ToolCallDelta } from "./toolCalls";

/** "account" = device login, billed from the subscription; "apikey" = hk-… key, billed from the API wallet. */
export type Mode = "account" | "apikey";

export interface Credential {
  mode: Mode;
  token: string;
}

/**
 * What the client needs from the session holder (AuthManager). Account sign-in uses short-lived tokens bound to
 * this device: requests carry the device id and client version, and an expired token is refreshed once.
 */
export interface SessionHooks {
  credential(): Promise<Credential | undefined>;
  /** rotate the account token; false when it can't be refreshed */
  refresh(): Promise<boolean>;
  /** the session was revoked / the key is invalid */
  onUnauthorized(mode: Mode, code?: string): void;
  deviceId: string;
}

/** 401 codes after which a refresh can't help (the server revoked the session). */
export const REVOKED_CODES = ["device_mismatch", "session_revoked", "refresh_token_reused", "upgrade_required", "invalid_grant"];

/** 402 codes of the subscription (plan windows / model not in plan). */
export const PLAN_CODES = ["limit_5h", "limit_week", "model_not_in_plan", "no_subscription"];

export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  /** false = blocked for the user's plan (account sign-in) */
  allowed: boolean;
  contextWindow?: number;
  maxOutput?: number;
  capabilities: string[];
  /** API price in Toman per 1M tokens (API key mode only) */
  price?: ModelPrice;
  /** short price hint for pickers */
  hint?: string;
}

export interface ModelPrice {
  unit: string;
  input?: number;
  output?: number;
  cachedInput?: number;
}

export interface AccountInfo {
  userName?: string;
  billing: "subscription" | "wallet";
  /** API wallet balance in Toman (API key mode) */
  balance?: number;
  /** plan name (account sign-in) */
  plan?: string;
  /** subscription windows (account sign-in) */
  usage?: PlanUsage;
  /** wallet low / a plan window ≥ 90%: show a warning */
  low: boolean;
  /** compact text for status bar / footer */
  label: string;
  detail?: string;
}

/** Build AccountInfo from an API wallet balance. */
export function walletAccount(balance: number, low: boolean, userName?: string): AccountInfo {
  return {
    userName,
    billing: "wallet",
    balance,
    low,
    label: `${fa(balance)} تومان`,
    detail: `موجودی کیف پول API: ${fa(balance)} تومان${low ? " — موجودی کم است؛ کیف پول API را شارژ کنید." : ""}`,
  };
}

/** "۲ ساعت و ۱۰ دقیقه" until an ISO time. */
export function untilText(iso?: string, now = Date.now()): string | undefined {
  if (!iso) return undefined;
  const m = Math.max(1, Math.ceil((Date.parse(iso) - now) / 60000));
  if (!Number.isFinite(m)) return undefined;
  const d = Math.floor(m / 1440), hh = Math.floor((m % 1440) / 60), mm = m % 60;
  return [d ? `${fa(d)} روز` : "", hh ? `${fa(hh)} ساعت` : "", d === 0 && mm ? `${fa(mm)} دقیقه` : ""].filter(Boolean).join(" و ");
}

/** Build AccountInfo from the subscription (plan name + window percentages; never money). */
export function subscriptionAccount(plan: string | undefined, usage: PlanUsage | undefined, userName?: string): AccountInfo {
  const five = usage?.fiveHour.usedPercent ?? 0;
  const week = usage?.week.usedPercent ?? 0;
  const top = Math.max(five, week);
  const line = (name: string, w?: UsageWindow) => {
    if (!w) return `${name}: —`;
    const until = w.usedPercent > 0 ? untilText(w.resetsAt) : undefined;
    return `${name}: ${fa(w.usedPercent)}٪ مصرف‌شده${until ? ` (آزاد شدن تا ${until} دیگر)` : ""}`;
  };
  return {
    userName,
    billing: "subscription",
    plan,
    usage,
    low: top >= 90,
    label: `${plan ?? "اشتراک"} · ${fa(top)}٪`,
    detail: [`پلن ${plan ?? "—"}`, line("سقف ۵ ساعته", usage?.fiveHour), line("سقف هفتگی", usage?.week)].join("\n"),
  };
}

/** "۶۰۰٬۰۰۰ / ۲٬۴۰۰٬۰۰۰ تومان در هر ۱M توکن" (input / output). */
export function priceHint(p?: ModelPrice): string | undefined {
  if (!p || !Number.isFinite(p.input) || !Number.isFinite(p.output)) return undefined;
  const per = !p.unit || p.unit === "1M_tokens" ? "در هر ۱M توکن (ورودی / خروجی)" : `به‌ازای هر ${p.unit}`;
  return `${fa(p.input!)} / ${fa(p.output!)} تومان ${per}`;
}

export type { ToolCall } from "./toolCalls";

/** OpenAI wire format: a user message with images becomes [{text}, {image_url}…]. */
export function wireMessage(m: ChatMessage): unknown {
  if (m.role !== "user" || !m.images?.length) {
    if ("images" in m) {
      const { images: _i, ...rest } = m;
      return rest;
    }
    return m;
  }
  return { role: "user", content: [{ type: "text", text: m.content }, ...m.images.map((url) => ({ type: "image_url", image_url: { url } }))] };
}

export type ChatMessage =
  | { role: "system" | "user"; content: string; /** data: URLs of attached images (user messages; sent as image_url parts) */ images?: string[] }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** OpenAI function-tool definition (passed through by the Hooshi API). */
export interface ToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatOptions {
  model: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  stop?: string[];
  signal?: AbortSignal;
  /** "completion" = inline suggestion (reported separately in usage) */
  purpose?: "completion";
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  /** omitted = provider default ("Auto") */
  reasoningEffort?: string;
}

export interface ChatResult {
  content: string;
  reasoning: string;
  /** Hooshi billing metadata from the final chunk: Toman cost + wallet balance (API key) or the plan windows (account) */
  meta?: { model?: string; cost?: number; currency?: string; balance?: number; billing?: string; usage?: RawPlanUsage };
  finishReason?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  toolCalls: ToolCall[];
  /** the connection dropped mid-answer: `content` is what had arrived, and the caller can continue it */
  interrupted?: boolean;
}

export interface Delta {
  content?: string;
  reasoning?: string;
  /** number of tool calls being streamed so far */
  toolCalls?: number;
}

export const TOP_UP_MESSAGE = "موجودی کیف پول API شما کافی نیست. برای ادامه، کیف پول API را از hooshi.ai/console/billing شارژ کنید.";

/** Error codes that mean "the API wallet needs a top-up". */
export const BALANCE_CODES = ["insufficient_balance", "insufficient_quota"];

export class HooshiError extends Error {
  constructor(
    message: string,
    public readonly status = 0,
    public readonly code?: string,
    /** "billing" → plans (account) / wallet top-up (API key); "signin" → offer sign-in; "update" → update the extension */
    public readonly action?: "billing" | "signin" | "update",
    public readonly retryAfterMs = 0,
  ) {
    super(message);
  }
}

const fa = (n: number) => Math.round(n).toLocaleString("fa-IR");

export const VERSION = typeof __HOOSHI_VERSION__ === "string" ? __HOOSHI_VERSION__ : "0.0.0";
export const USER_AGENT = `hooshi-vscode/${VERSION}`;
/** X-Hooshi-Client: the server only accepts supported extension versions for account sign-in */
export const CLIENT_ID = `vscode/${VERSION}`;

/** Wrap a low-level fetch failure into a user-facing error that names the cause. */
export function networkError(e: unknown): HooshiError {
  const d = describeNetworkError(e);
  const tail = d.code === "unknown" ? (e as Error)?.message ?? "fetch failed" : d.code;
  return new HooshiError(`${d.message} اینترنت، VPN یا تنظیم پراکسی VS Code (http.proxy) را بررسی کنید. (${tail})`, 0, "network");
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

export class HooshiClient {
  /** diagnostics sink (the "Hooshi" output channel). Never receives tokens or request bodies. */
  logger?: (line: string) => void;

  constructor(private readonly hooks: SessionHooks) {}

  /** Headers that bind account-sign-in requests to this device and the official client. */
  private deviceHeaders(): Record<string, string> {
    return { "X-Hooshi-Client": CLIENT_ID, "X-Hooshi-Device": this.hooks.deviceId };
  }

  private log(line: string): void {
    this.logger?.(`${new Date().toISOString()} ${line}`);
  }

  // ------------------------------------------------------------------ http

  private async request(path: string, init: RequestInit & { auth?: boolean } = {}, retried = false): Promise<Response> {
    return this.requestOnce(path, init, retried);
  }

  private async requestOnce(path: string, init: RequestInit & { auth?: boolean }, retried: boolean): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT, ...(init.headers as Record<string, string>) };
    let cred: Credential | undefined;
    if (init.auth !== false) {
      cred = await this.hooks.credential();
      if (!cred) throw new HooshiError("ابتدا وارد حساب هوشی شوید.", 401, "not_signed_in", "signin");
      headers.Authorization = `Bearer ${cred.token}`;
      if (cred.mode === "account") Object.assign(headers, this.deviceHeaders());
    }
    if (init.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    const res = await this.fetchBusyRetry(path, { ...init, headers });
    if (res.status === 401 && cred?.mode === "account" && !retried) {
      // access tokens live an hour: refresh once and retry, unless the server revoked the session
      const code = await peekCode(res);
      if (!code || !REVOKED_CODES.includes(code)) {
        if (await this.hooks.refresh()) return this.request(path, init, true);
      }
      throw this.unauthorized(cred.mode, code);
    }
    if (!res.ok) throw await this.toError(res, cred?.mode);
    return res;
  }

  private unauthorized(mode: Mode, code?: string): HooshiError {
    this.hooks.onUnauthorized(mode, code);
    return new HooshiError(revokedMessage(mode, code), 401, code, "signin");
  }

  /** fetch + readable network errors + backoff retries: a dropped connection must not end the chat. */
  private async fetchWithRetry(path: string, init: RequestInit, url = config.apiBaseUrl() + path): Promise<Response> {
    const method = init.method ?? "GET";
    for (let attempt = 0; ; attempt++) {
      try {
        return await fetch(url, init);
      } catch (e) {
        if ((e as Error).name === "AbortError" || init.signal?.aborted) throw e;
        const d = describeNetworkError(e);
        this.log(`[net] ${method} ${path} failed (attempt ${attempt + 1}): ${d.code} — ${errorChain(e)}`);
        if (attempt < CONNECT_ATTEMPTS - 1) {
          const wait = Math.round(CONNECT_BACKOFF_MS * 2 ** attempt * (0.5 + Math.random()));
          this.log(`[net] retrying ${method} ${path} in ${wait}ms`);
          await delay(wait, init.signal ?? undefined);
          if (init.signal?.aborted) throw e;
          continue;
        }
        throw networkError(e);
      }
    }
  }

  /** fetch + the busy retry: a request refused while too many are in flight clears by itself in seconds. */
  private async fetchBusyRetry(path: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchWithRetry(path, init);
      if (res.status !== 429 || attempt >= BUSY_RETRIES) return res;
      let code: string | undefined;
      try {
        code = ((await res.clone().json()) as { error?: { code?: string } }).error?.code;
      } catch {
        return res;
      }
      if (code !== "too_many_concurrent") return res;
      const wait = Math.max(500, retryAfter(res) || 2000) + Math.floor(Math.random() * 500);
      this.log(`[net] ${path} busy (too_many_concurrent); retrying in ${wait}ms`);
      await delay(wait, init.signal ?? undefined);
      if (init.signal?.aborted) return res;
    }
  }

  private async toError(res: Response, mode?: Mode): Promise<HooshiError> {
    let body: { error?: { message?: string; code?: string; type?: string } | string; message?: string; code?: string } = {};
    try {
      body = (await res.json()) as typeof body;
    } catch {
      /* not JSON */
    }
    const err = typeof body.error === "object" ? body.error : undefined;
    const code = err?.code ?? (typeof body.error === "string" ? body.error : undefined) ?? body.code;
    const serverMsg = err?.message ?? body.message;

    if (res.status === 401) {
      if (mode) return this.unauthorized(mode, code);
      return new HooshiError(revokedMessage(mode, code), 401, code, "signin");
    }
    if (res.status === 402) {
      return new HooshiError(paymentMessage(code, serverMsg), 402, code ?? (mode === "account" ? "no_subscription" : "insufficient_balance"), "billing");
    }
    if (res.status === 426) {
      return new HooshiError("نسخهٔ افزونهٔ هوشی قدیمی است؛ آن را از بخش Extensions به‌روزرسانی کنید.", 426, "upgrade_required", "update");
    }
    if (res.status === 403) return new HooshiError(serverMsg || "دسترسی به این مدل یا قابلیت مجاز نیست.", 403, code);
    if (res.status === 404) return new HooshiError(serverMsg || "مدل یا سرویس درخواستی پیدا نشد.", 404, code);
    if (res.status === 429) return new HooshiError(code === "too_many_concurrent" && serverMsg ? serverMsg : "تعداد درخواست‌ها زیاد است؛ چند لحظه صبر کنید و دوباره تلاش کنید.", 429, code, undefined, retryAfter(res));
    if (res.status >= 500) return new HooshiError(serverMsg || "سرور هوشی یا سرویس‌دهندهٔ مدل موقتاً در دسترس نیست. کمی بعد دوباره تلاش کنید یا مدل دیگری انتخاب کنید.", res.status, code);
    return new HooshiError(serverMsg || `خطای ${res.status}`, res.status, code);
  }

  private async json<T>(path: string, init: RequestInit & { auth?: boolean } = {}): Promise<T> {
    return (await (await this.request(path, init)).json()) as T;
  }

  // ------------------------------------------------------------------ endpoints

  async listModels(mode: Mode): Promise<IdeModelList> {
    if (mode === "account") {
      return parseIdeModels(await this.json<IdeModels>("/api/ide/models"));
    }
    return { models: parseV1Models(await this.json<V1Models>("/v1/models", { auth: false })) };
  }

  async account(mode: Mode): Promise<AccountInfo> {
    if (mode === "account") {
      const me = await this.json<{ user?: { name?: string }; plan?: { name?: string } | null; usage?: RawPlanUsage }>("/api/ide/me");
      return subscriptionAccount(me.plan?.name, parsePlanUsage(me.usage), me.user?.name);
    }
    const b = await this.json<{ balance: number; min_required?: number }>("/v1/balance");
    return walletAccount(b.balance, b.balance <= 0 || (b.min_required != null && b.balance < b.min_required));
  }

  /** Usage of the last `days` days: plan windows + requests (account) or Toman spend + wallet balance (API key). */
  async usage(mode: Mode, days = 14): Promise<UiUsage> {
    if (mode === "account") return normalizeIdeUsage(await this.json<IdeUsageResponse>(`/api/ide/usage?days=${days}`), days);
    const [u, b] = await Promise.all([this.json<V1UsageResponse>(`/v1/usage?days=${days}`), this.json<{ balance?: number; min_required?: number }>("/v1/balance").catch(() => undefined)]);
    return normalizeV1Usage(u, b, days);
  }

  /** Validate an API key without storing it. */
  async checkApiKey(key: string): Promise<{ balance: number; minRequired: number }> {
    const res = await this.fetchBusyRetry("/v1/balance", { headers: { Authorization: `Bearer ${key}`, Accept: "application/json", "User-Agent": USER_AGENT } });
    if (!res.ok) throw await this.toError(res);
    const b = (await res.json()) as { balance: number; min_required?: number };
    return { balance: b.balance, minRequired: b.min_required ?? 0 };
  }

  private chatPath(mode: Mode): string {
    return mode === "account" ? "/api/ide/chat/completions" : "/v1/chat/completions";
  }

  private purposeHeaders(o: ChatOptions): Record<string, string> {
    return o.purpose ? { "X-Hooshi-Purpose": o.purpose } : {};
  }

  private body(o: ChatOptions, stream: boolean): string {
    return JSON.stringify({
      model: o.model,
      messages: o.messages.map(wireMessage),
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      max_tokens: o.maxTokens ?? config.maxTokens(),
      temperature: o.temperature ?? config.temperature(),
      ...(o.stop ? { stop: o.stop } : {}),
      ...(o.tools?.length ? { tools: o.tools, tool_choice: o.toolChoice ?? "auto" } : {}),
      ...(o.reasoningEffort ? { reasoning_effort: o.reasoningEffort } : {}),
    });
  }

  /** Streaming chat completion. Resolves with the full text and tool calls; throws HooshiError or AbortError. */
  async chatStream(mode: Mode, o: ChatOptions, onDelta: (d: Delta) => void): Promise<ChatResult> {
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await this.request(this.chatPath(mode), { method: "POST", body: this.body(o, true), signal: o.signal, headers: { Accept: "text/event-stream", ...this.purposeHeaders(o) } });
      } catch (e) {
        if (attempt < STREAM_ATTEMPTS && isTransient(e) && !o.signal?.aborted) {
          const wait = streamDelay(attempt, e);
          this.log(`[net] chat request failed (${(e as Error).message}); retrying in ${wait}ms`);
          await delay(wait, o.signal);
          if (o.signal?.aborted) throw e;
          continue;
        }
        throw e;
      }
      const out: ChatResult = { content: "", reasoning: "", toolCalls: [] };
      const calls = new ToolCallAccumulator();
      if (!res.body) throw new HooshiError("پاسخی از سرور دریافت نشد.", 502);
      let sawDone = false;
      try {
        for await (const data of readSse(res.body)) {
          if (data === "[DONE]") {
            sawDone = true;
            break;
          }
          let chunk: StreamChunk;
          try {
            chunk = JSON.parse(data) as StreamChunk;
          } catch {
            continue;
          }
          if (chunk.error) {
            const code = String(chunk.error.code ?? chunk.error.type ?? "");
            const billing = BALANCE_CODES.includes(code) || PLAN_CODES.includes(code) || code === "spend_limit_reached";
            const message = billing ? paymentMessage(code, chunk.error.message) : chunk.error.message || "خطا در دریافت پاسخ از مدل.";
            const status = typeof chunk.error.code === "number" ? chunk.error.code : billing ? 402 : 502;
            throw new HooshiError(message, code === "context_too_long" ? 400 : status, code, billing ? "billing" : undefined);
          }
          if (chunk.hooshi) out.meta = chunk.hooshi;
          if (chunk.usage) out.usage = chunk.usage;
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          const d = choice.delta ?? {};
          const delta: Delta = {};
          if (d.content) {
            out.content += d.content;
            delta.content = d.content;
          }
          const r = d.reasoning_content ?? d.reasoning;
          if (r) {
            out.reasoning += r;
            delta.reasoning = r;
          }
          if (d.tool_calls?.length) {
            calls.add(d.tool_calls);
            delta.toolCalls = calls.size;
          }
          if (delta.content || delta.reasoning || delta.toolCalls) {
            onDelta(delta);
          }
          if (choice.finish_reason) out.finishReason = choice.finish_reason;
        }
      } catch (e) {
        if ((e as Error).name === "AbortError" || o.signal?.aborted) throw e;
        // a stream the provider cut off with nothing shown yet is simply tried again
        if (!out.content && !out.reasoning && attempt < STREAM_ATTEMPTS && isTransient(e)) {
          const wait = streamDelay(attempt, e);
          this.log(`[net] stream failed before any content (${errorChain(e)}); retrying in ${wait}ms`);
          await delay(wait, o.signal);
          if (o.signal?.aborted) throw e;
          continue;
        }
        // an error chunk is a real answer from the model: pass it on, unless it was a transient failure with content to keep
        if (!(e instanceof HooshiError) || (isTransient(e) && (out.content || out.reasoning))) {
          if (out.content || out.reasoning) {
            this.log(`[net] stream dropped after ${out.content.length} chars: ${errorChain(e)}`);
            out.interrupted = true;
            return out;
          }
        }
        if (e instanceof HooshiError) throw e;
        this.log(`[net] stream interrupted: ${errorChain(e)}`);
        throw networkError(e);
      }
      out.toolCalls = calls.result();
      // a stream that closes without a finish_reason/[DONE] was cut off along the way: keep the partial answer
      if (!sawDone && !out.finishReason) {
        out.toolCalls = [];
        if (out.content || out.reasoning) {
          this.log(`[net] stream ended unexpectedly after ${out.content.length} chars`);
          out.interrupted = true;
          return out;
        }
        if (attempt < STREAM_ATTEMPTS && !o.signal?.aborted) {
          const wait = streamDelay(attempt);
          this.log(`[net] empty stream; retrying in ${wait}ms`);
          await delay(wait, o.signal);
          if (o.signal?.aborted) throw new HooshiError("پاسخ دریافت نشد.", 0, "aborted");
          continue;
        }
        throw new HooshiError("جریان پاسخ پیش از تکمیل قطع شد.", 502, "network");
      }
      return out;
    }
  }

  /** Non-streaming completion (inline suggestions, commit messages). */
  async complete(mode: Mode, o: ChatOptions): Promise<ChatResult> {
    const r = await this.json<{ choices?: { message?: { content?: string | null; reasoning_content?: string }; finish_reason?: string }[]; hooshi?: ChatResult["meta"] }>(
      this.chatPath(mode),
      { method: "POST", body: this.body(o, false), signal: o.signal, headers: this.purposeHeaders(o) },
    );
    const c = r.choices?.[0];
    return { content: c?.message?.content ?? "", reasoning: c?.message?.reasoning_content ?? "", meta: r.hooshi, finishReason: c?.finish_reason, toolCalls: [] };
  }

  // ------------------------------------------------------------------ device login

  async startDevice(deviceName: string): Promise<DeviceStart> {
    return this.json<DeviceStart>("/api/ide/device", {
      method: "POST", auth: false,
      body: JSON.stringify({ client: "vscode", device_name: deviceName, device_id: this.hooks.deviceId, client_version: VERSION }),
    });
  }

  /** One poll. Returns the session tokens, or the pending error code. */
  async pollDevice(deviceCode: string): Promise<{ session?: SessionTokens; userName?: string; error?: string }> {
    let res: Response;
    try {
      res = await fetch(config.apiBaseUrl() + "/api/ide/device/token", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT, ...this.deviceHeaders() },
        body: JSON.stringify({ device_code: deviceCode, device_id: this.hooks.deviceId }),
      });
    } catch (e) {
      this.log(`[net] device poll failed: ${errorChain(e)}`);
      return { error: "network" }; // transient: keep polling
    }
    const body = (await res.json().catch(() => ({}))) as TokenResponse & { user?: { name?: string }; error?: string | { code?: string } };
    if (res.ok && body.access_token) return { session: toSession(body), userName: body.user?.name };
    const error = typeof body.error === "string" ? body.error : body.error?.code;
    if (res.status === 429) return { error: "slow_down" };
    return { error: error ?? (res.status >= 500 ? "network" : `http_${res.status}`) };
  }

  /** Rotate the account session. `error` "revoked" = sign in again; "network" = try later with the same tokens. */
  async refreshSession(refreshToken: string): Promise<{ session?: SessionTokens; error?: "revoked" | "network"; code?: string }> {
    let res: Response;
    try {
      res = await this.fetchWithRetry("/api/ide/token/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT, ...this.deviceHeaders() },
        body: JSON.stringify({ refresh_token: refreshToken, device_id: this.hooks.deviceId, client_version: VERSION }),
      });
    } catch (e) {
      this.log(`[auth] refresh failed: ${errorChain(e)}`);
      return { error: "network" };
    }
    const body = (await res.json().catch(() => ({}))) as TokenResponse & { error?: { code?: string } | string };
    if (res.ok && body.access_token && body.refresh_token) return { session: toSession(body) };
    const code = typeof body.error === "string" ? body.error : body.error?.code;
    this.log(`[auth] refresh refused: ${res.status} ${code ?? ""}`);
    return res.status === 400 || res.status === 401 ? { error: "revoked", code } : { error: "network", code };
  }

  async logout(): Promise<void> {
    await this.request("/api/ide/logout", { method: "POST" }).catch(() => undefined);
  }
}

/** Account sign-in: 1-hour access token + single-use refresh token. */
export interface SessionTokens {
  accessToken: string;
  refreshToken?: string;
  /** epoch ms */
  expiresAt: number;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

function toSession(b: TokenResponse, now = Date.now()): SessionTokens {
  return { accessToken: b.access_token!, refreshToken: b.refresh_token, expiresAt: now + Math.max(60, b.expires_in ?? 3600) * 1000 };
}

/** Error code of a JSON error response, without consuming the original body. */
async function peekCode(res: Response): Promise<string | undefined> {
  try {
    const b = (await res.clone().json()) as { error?: { code?: string } | string; code?: string };
    return (typeof b.error === "object" ? b.error?.code : b.error) ?? b.code;
  } catch {
    return undefined;
  }
}

/** Persian message for a 401. */
export function revokedMessage(mode: Mode | undefined, code?: string): string {
  if (mode === "apikey") return "کلید API نامعتبر، غیرفعال یا منقضی است. کلید جدیدی وارد کنید.";
  switch (code) {
    case "device_mismatch":
      return "این نشست روی دستگاه دیگری استفاده شد و برای امنیت حساب لغو شد. دوباره وارد شوید.";
    case "refresh_token_reused":
      return "این نشست هم‌زمان در جای دیگری هم استفاده شد و برای امنیت حساب لغو شد. دوباره وارد شوید.";
    case "upgrade_required":
      return "نسخهٔ افزونهٔ هوشی قدیمی است؛ افزونه را به‌روزرسانی کنید و دوباره وارد شوید.";
    default:
      return "نشست شما منقضی شده یا از پنل هوشی لغو شده است. دوباره وارد شوید.";
  }
}

export interface DeviceStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

interface StreamChunk {
  choices?: { delta?: { content?: string | null; reasoning_content?: string; reasoning?: string; tool_calls?: ToolCallDelta[] }; finish_reason?: string | null }[];
  error?: { message?: string; type?: string; code?: string | number };
  hooshi?: ChatResult["meta"];
  usage?: ChatResult["usage"];
}

/** Persian message for a 402 / billing error. */
export function paymentMessage(code: string | undefined, serverMsg?: string): string {
  if (code === "spend_limit_reached") return "سقف هزینهٔ ماهانهٔ این کلید API پر شده است.";
  if (code && PLAN_CODES.includes(code)) {
    if (serverMsg) return serverMsg;
    if (code === "limit_5h") return "سقف ۵ ساعتهٔ پلن شما پر شده است؛ کمی بعد دوباره تلاش کنید یا پلن را ارتقا دهید.";
    if (code === "limit_week") return "سقف هفتگی پلن شما پر شده است؛ پلن را ارتقا دهید یا تا آزاد شدن سقف صبر کنید.";
    if (code === "model_not_in_plan") return "این مدل در پلن شما نیست؛ پلن را ارتقا دهید یا مدل دیگری انتخاب کنید.";
    return "اشتراک فعالی ندارید؛ از hooshi.ai/app/billing پلن بخرید یا با کلید API وارد شوید.";
  }
  if (!code || BALANCE_CODES.includes(code)) return TOP_UP_MESSAGE;
  return serverMsg || TOP_UP_MESSAGE;
}

export interface IdeModels {
  data: {
    id: string; name: string; provider?: string; provider_name?: string; allowed?: boolean;
    context_window?: number; max_output?: number; capabilities?: string[];
    price?: { unit?: string; input?: number; output?: number; cached_input?: number };
  }[];
  /** model the admin picked for the extension (first run / after an update), when it is available to this user */
  default_model?: string | null;
  /** the admin wants this model every time the extension starts, whatever the user picked */
  force_default_model?: boolean;
}

/** The model list plus what the admin picked as the extension's default. */
export interface IdeModelList {
  models: ModelInfo[];
  defaultModel?: string;
  forceDefault?: boolean;
}

export function parseIdeModels(r: IdeModels): IdeModelList {
  const models = (r.data ?? []).map((m) => {
    const price: ModelPrice | undefined = m.price
      ? { unit: m.price.unit ?? "1M_tokens", input: num(m.price.input), output: num(m.price.output), cachedInput: num(m.price.cached_input) }
      : undefined;
    return {
      id: m.id,
      name: m.name || m.id,
      provider: m.provider || m.id.split("/")[0],
      allowed: m.allowed !== false,
      contextWindow: m.context_window,
      maxOutput: m.max_output,
      capabilities: m.capabilities ?? [],
      price,
      hint: m.allowed === false ? "در پلن شما نیست" : priceHint(price),
    };
  });
  const def = r.default_model && models.some((m) => m.id === r.default_model) ? r.default_model : undefined;
  return { models, defaultModel: def, forceDefault: !!r.force_default_model && !!def };
}

function num(v: unknown): number | undefined {
  const n = Number(v);
  return v != null && Number.isFinite(n) ? n : undefined;
}

export interface V1Models {
  data: { id: string; name?: string; type?: string; owned_by?: string; context_window?: number; max_output_tokens?: number; capabilities?: string[]; pricing?: Record<string, unknown> }[];
}

export function parseV1Models(r: V1Models): ModelInfo[] {
  return r.data
    .filter((m) => (m.type ?? "chat") === "chat")
    .map((m) => {
      const p = m.pricing ?? {};
      const input = num(p.input ?? p.input_per_1m);
      const output = num(p.output ?? p.output_per_1m);
      const price: ModelPrice | undefined = input != null && output != null ? { unit: "1M_tokens", input, output, cachedInput: num(p.cached_input) } : undefined;
      return {
        id: m.id,
        name: m.name ?? m.id,
        provider: m.owned_by ?? m.id.split("/")[0],
        allowed: true,
        contextWindow: m.context_window,
        maxOutput: m.max_output_tokens,
        capabilities: m.capabilities ?? [],
        price,
        hint: priceHint(price),
      };
    });
}
