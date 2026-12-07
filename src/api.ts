import { config } from "./config";
import { describeNetworkError, errorChain, RETRY_DELAY_MS, shouldRetry } from "./net";
import type { UiUsage } from "./protocol";
import { readSse } from "./sse";
import { IdeUsageResponse, normalizeIdeUsage, normalizeV1Usage, V1UsageResponse } from "./usage";
import { ToolCall, ToolCallAccumulator, ToolCallDelta } from "./toolCalls";

/** "account" = device login (VS Code token), "apikey" = hk-… key. Both are billed from the user's API wallet. */
export type Mode = "account" | "apikey";

export interface Credential {
  mode: Mode;
  token: string;
}

export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  /** every model is allowed under API-wallet billing; kept for forward compatibility */
  allowed: boolean;
  contextWindow?: number;
  maxOutput?: number;
  capabilities: string[];
  /** API price in Toman per 1M tokens (or per unit) */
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
  /** API wallet balance in Toman */
  balance: number;
  /** balance is below the minimum needed for a request */
  low: boolean;
  /** compact text for status bar / footer */
  label: string;
  detail?: string;
}

/** Build AccountInfo from an API wallet balance. */
export function walletAccount(balance: number, low: boolean, userName?: string): AccountInfo {
  return {
    userName,
    balance,
    low,
    label: `${fa(balance)} تومان`,
    detail: `موجودی کیف پول API: ${fa(balance)} تومان${low ? " — موجودی کم است؛ کیف پول API را شارژ کنید." : ""}`,
  };
}

/** "۶۰۰٬۰۰۰ / ۲٬۴۰۰٬۰۰۰ تومان در هر ۱M توکن" (input / output). */
export function priceHint(p?: ModelPrice): string | undefined {
  if (!p || !Number.isFinite(p.input) || !Number.isFinite(p.output)) return undefined;
  const per = !p.unit || p.unit === "1M_tokens" ? "در هر ۱M توکن (ورودی / خروجی)" : `به‌ازای هر ${p.unit}`;
  return `${fa(p.input!)} / ${fa(p.output!)} تومان ${per}`;
}

export type { ToolCall } from "./toolCalls";

export type ChatMessage =
  | { role: "system" | "user"; content: string }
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
  /** Hooshi billing metadata from the final chunk: cost in Toman and the wallet balance after it */
  meta?: { model?: string; cost?: number; currency?: string; balance?: number };
  finishReason?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  toolCalls: ToolCall[];
}

export interface Delta {
  content?: string;
  reasoning?: string;
  /** number of tool calls being streamed so far */
  toolCalls?: number;
}

/** Error with a user-facing Persian message. */
export const TOP_UP_MESSAGE = "موجودی کیف پول API شما کافی نیست. برای ادامه، کیف پول API را از hooshi.ai/console/billing شارژ کنید.";

/** Error codes that mean "the API wallet needs a top-up". */
export const BALANCE_CODES = ["insufficient_balance", "insufficient_quota"];

export class HooshiError extends Error {
  constructor(
    message: string,
    public readonly status = 0,
    public readonly code?: string,
    /** "billing" → offer a button to the billing page; "signin" → offer sign-in */
    public readonly action?: "billing" | "signin",
  ) {
    super(message);
  }
}

const fa = (n: number) => Math.round(n).toLocaleString("fa-IR");

export const USER_AGENT = `hooshi-vscode/${typeof __HOOSHI_VERSION__ === "string" ? __HOOSHI_VERSION__ : "dev"}`;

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
      resolve();
    }
  });
}

export class HooshiClient {
  /** diagnostics sink (the "Hooshi" output channel). Never receives tokens or request bodies. */
  logger?: (line: string) => void;

  constructor(
    private readonly credential: () => Promise<Credential | undefined>,
    private readonly onUnauthorized: (mode: Mode) => void,
  ) {}

  private log(line: string): void {
    this.logger?.(`${new Date().toISOString()} ${line}`);
  }

  // ------------------------------------------------------------------ http

  private async request(path: string, init: RequestInit & { auth?: boolean } = {}): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT, ...(init.headers as Record<string, string>) };
    let cred: Credential | undefined;
    if (init.auth !== false) {
      cred = await this.credential();
      if (!cred) throw new HooshiError("ابتدا وارد حساب هوشی شوید.", 401, "not_signed_in", "signin");
      headers.Authorization = `Bearer ${cred.token}`;
    }
    if (init.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    const res = await this.fetchWithRetry(path, { ...init, headers });
    if (!res.ok) throw await this.toError(res, cred?.mode);
    return res;
  }

  /** fetch + readable network errors + one retry when the request certainly never left this machine. */
  private async fetchWithRetry(path: string, init: RequestInit, url = config.apiBaseUrl() + path): Promise<Response> {
    const method = init.method ?? "GET";
    for (let attempt = 0; ; attempt++) {
      try {
        return await fetch(url, init);
      } catch (e) {
        if ((e as Error).name === "AbortError" || init.signal?.aborted) throw e;
        const d = describeNetworkError(e);
        this.log(`[net] ${method} ${path} failed (attempt ${attempt + 1}): ${d.code} — ${errorChain(e)}`);
        if (shouldRetry(e, attempt, !!init.signal?.aborted)) {
          this.log(`[net] retrying ${method} ${path} in ${RETRY_DELAY_MS}ms (request was never sent)`);
          await delay(RETRY_DELAY_MS, init.signal ?? undefined);
          if (init.signal?.aborted) throw e;
          continue;
        }
        throw networkError(e);
      }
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
      if (mode) this.onUnauthorized(mode);
      return new HooshiError(
        mode === "apikey" ? "کلید API نامعتبر، غیرفعال یا منقضی است. کلید جدیدی وارد کنید." : "نشست شما منقضی شده یا از پنل هوشی لغو شده است. دوباره وارد شوید.",
        401, code, "signin",
      );
    }
    if (res.status === 402) {
      return new HooshiError(paymentMessage(code, serverMsg), 402, code ?? "insufficient_balance", "billing");
    }
    if (res.status === 403) return new HooshiError(serverMsg || "دسترسی به این مدل یا قابلیت مجاز نیست.", 403, code);
    if (res.status === 404) return new HooshiError(serverMsg || "مدل یا سرویس درخواستی پیدا نشد.", 404, code);
    if (res.status === 429) return new HooshiError("تعداد درخواست‌ها زیاد است؛ چند لحظه صبر کنید و دوباره تلاش کنید.", 429, code);
    if (res.status >= 500) return new HooshiError(serverMsg || "سرور هوشی یا سرویس‌دهندهٔ مدل موقتاً در دسترس نیست. کمی بعد دوباره تلاش کنید یا مدل دیگری انتخاب کنید.", res.status, code);
    return new HooshiError(serverMsg || `خطای ${res.status}`, res.status, code);
  }

  private async json<T>(path: string, init: RequestInit & { auth?: boolean } = {}): Promise<T> {
    return (await (await this.request(path, init)).json()) as T;
  }

  // ------------------------------------------------------------------ endpoints

  async listModels(mode: Mode): Promise<ModelInfo[]> {
    if (mode === "account") {
      return parseIdeModels(await this.json<IdeModels>("/api/ide/models"));
    }
    return parseV1Models(await this.json<V1Models>("/v1/models", { auth: false }));
  }

  async account(mode: Mode): Promise<AccountInfo> {
    if (mode === "account") {
      const me = await this.json<{ user?: { name?: string }; wallet?: { balance?: number }; low_balance?: boolean }>("/api/ide/me");
      const balance = Number(me.wallet?.balance ?? 0);
      return walletAccount(balance, me.low_balance ?? balance <= 0, me.user?.name);
    }
    const b = await this.json<{ balance: number; min_required?: number }>("/v1/balance");
    return walletAccount(b.balance, b.balance <= 0 || (b.min_required != null && b.balance < b.min_required));
  }

  /** Usage of the last `days` days: spend in Toman + API wallet balance (both modes). */
  async usage(mode: Mode, days = 14): Promise<UiUsage> {
    if (mode === "account") return normalizeIdeUsage(await this.json<IdeUsageResponse>(`/api/ide/usage?days=${days}`), days);
    const [u, b] = await Promise.all([this.json<V1UsageResponse>(`/v1/usage?days=${days}`), this.json<{ balance?: number; min_required?: number }>("/v1/balance").catch(() => undefined)]);
    return normalizeV1Usage(u, b, days);
  }

  /** Validate an API key without storing it. */
  async checkApiKey(key: string): Promise<{ balance: number; minRequired: number }> {
    const res = await this.fetchWithRetry("/v1/balance", { headers: { Authorization: `Bearer ${key}`, Accept: "application/json", "User-Agent": USER_AGENT } });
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
      messages: o.messages,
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
    const res = await this.request(this.chatPath(mode), { method: "POST", body: this.body(o, true), signal: o.signal, headers: { Accept: "text/event-stream", ...this.purposeHeaders(o) } });
    const out: ChatResult = { content: "", reasoning: "", toolCalls: [] };
    const calls = new ToolCallAccumulator();
    if (!res.body) throw new HooshiError("پاسخی از سرور دریافت نشد.", 502);
    try {
      for await (const data of readSse(res.body)) {
        if (data === "[DONE]") break;
        let chunk: StreamChunk;
        try {
          chunk = JSON.parse(data) as StreamChunk;
        } catch {
          continue;
        }
        if (chunk.error) {
          const code = String(chunk.error.code ?? chunk.error.type ?? "");
          const billing = BALANCE_CODES.includes(code) || code === "spend_limit_reached";
          const message = billing ? paymentMessage(code, chunk.error.message) : chunk.error.message || "خطا در دریافت پاسخ از مدل.";
          throw new HooshiError(message, typeof chunk.error.code === "number" ? chunk.error.code : billing ? 402 : 502, code, billing ? "billing" : undefined);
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
        if (delta.content || delta.reasoning || delta.toolCalls) onDelta(delta);
        if (choice.finish_reason) out.finishReason = choice.finish_reason;
      }
    } catch (e) {
      if ((e as Error).name === "AbortError" || o.signal?.aborted || e instanceof HooshiError) throw e;
      // connection dropped while streaming: the request was sent, so never retry
      this.log(`[net] stream interrupted: ${errorChain(e)}`);
      throw networkError(e);
    }
    out.toolCalls = calls.result();
    return out;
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
    return this.json<DeviceStart>("/api/ide/device", { method: "POST", auth: false, body: JSON.stringify({ client: "vscode", device_name: deviceName }) });
  }

  /** One poll. Returns the token, or the pending error code. */
  async pollDevice(deviceCode: string): Promise<{ token?: string; userName?: string; error?: string }> {
    let res: Response;
    try {
      res = await fetch(config.apiBaseUrl() + "/api/ide/device/token", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT },
        body: JSON.stringify({ device_code: deviceCode }),
      });
    } catch (e) {
      this.log(`[net] device poll failed: ${errorChain(e)}`);
      return { error: "network" }; // transient: keep polling
    }
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; user?: { name?: string }; error?: string | { code?: string } };
    if (res.ok && body.access_token) return { token: body.access_token, userName: body.user?.name };
    const error = typeof body.error === "string" ? body.error : body.error?.code;
    if (res.status === 429) return { error: "slow_down" };
    return { error: error ?? (res.status >= 500 ? "network" : `http_${res.status}`) };
  }

  async logout(): Promise<void> {
    await this.request("/api/ide/logout", { method: "POST" }).catch(() => undefined);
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
  if (!code || BALANCE_CODES.includes(code)) return TOP_UP_MESSAGE;
  return serverMsg || TOP_UP_MESSAGE;
}

export interface IdeModels {
  data: {
    id: string; name: string; provider?: string; provider_name?: string; allowed?: boolean;
    context_window?: number; max_output?: number; capabilities?: string[];
    price?: { unit?: string; input?: number; output?: number; cached_input?: number };
  }[];
}

export function parseIdeModels(r: IdeModels): ModelInfo[] {
  return (r.data ?? []).map((m) => {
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
      hint: priceHint(price),
    };
  });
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
