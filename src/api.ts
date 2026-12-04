import { config } from "./config";
import { describeNetworkError, errorChain, RETRY_DELAY_MS, shouldRetry } from "./net";
import type { UiUsage } from "./protocol";
import { readSse } from "./sse";
import { IdeUsageResponse, normalizeIdeUsage, normalizeV1Usage, V1UsageResponse } from "./usage";
import { ToolCall, ToolCallAccumulator, ToolCallDelta } from "./toolCalls";

export type Mode = "subscription" | "apikey";

export interface Credential {
  mode: Mode;
  token: string;
}

export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  allowed: boolean;
  tier?: string;
  contextWindow?: number;
  maxOutput?: number;
  capabilities: string[];
  /** short price/credit hint for pickers */
  hint?: string;
}

export interface AccountInfo {
  userName?: string;
  /** compact text for status bar / footer */
  label: string;
  detail?: string;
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
  /** "completion" = inline suggestion: not counted against the plan's daily message limit */
  purpose?: "completion";
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  /** omitted = provider default ("Auto") */
  reasoningEffort?: string;
}

export interface ChatResult {
  content: string;
  reasoning: string;
  /** Hooshi billing metadata from the final chunk (credits or cost) */
  meta?: { model?: string; credits?: number; cost?: number; currency?: string };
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
      const msgs: Record<string, string> = {
        credits_exhausted: "اعتبار ماهانهٔ اشتراک شما تمام شده است.",
        model_not_in_plan: "این مدل در پلن فعلی شما نیست. پلن را ارتقا دهید یا مدل دیگری انتخاب کنید.",
        daily_limit: "سقف پیام روزانهٔ پلن شما پر شده است.",
        no_subscription: "اشتراک فعالی ندارید.",
        insufficient_quota: "موجودی کیف پول API کافی نیست. کیف پول را شارژ کنید.",
        spend_limit_reached: "سقف هزینهٔ ماهانهٔ این کلید API پر شده است.",
      };
      return new HooshiError((code && msgs[code]) || serverMsg || "اعتبار کافی نیست.", 402, code, "billing");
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
    if (mode === "subscription") {
      type Row = { id: string; name: string; provider: string; tier?: string; allowed: boolean; context_window?: number; max_output?: number; capabilities?: string[]; credits_per_message?: number };
      const { data } = await this.json<{ data: Row[] }>("/api/ide/models");
      return data.map((m) => ({
        id: m.id, name: m.name, provider: m.provider || m.id.split("/")[0], allowed: m.allowed !== false, tier: m.tier,
        contextWindow: m.context_window, maxOutput: m.max_output, capabilities: m.capabilities ?? [],
        hint: m.credits_per_message != null ? `≈ ${m.credits_per_message.toLocaleString("fa-IR")} اعتبار / پیام` : undefined,
      }));
    }
    return parseV1Models(await this.json<V1Models>("/v1/models", { auth: false }));
  }

  async account(mode: Mode): Promise<AccountInfo> {
    if (mode === "subscription") {
      const me = await this.json<{ user?: { name?: string }; plan?: { name?: string }; credits?: { total?: number; used?: number; remaining?: number }; ends_at?: string }>("/api/ide/me");
      const remaining = me.credits?.remaining ?? 0;
      return {
        userName: me.user?.name,
        label: `${fa(remaining)} اعتبار`,
        detail: `پلن ${me.plan?.name ?? "—"} · ${fa(remaining)} از ${fa(me.credits?.total ?? 0)} اعتبار باقی‌مانده`,
      };
    }
    const b = await this.json<{ balance: number }>("/v1/balance");
    return { label: `${fa(b.balance)} تومان`, detail: `موجودی کیف پول API: ${fa(b.balance)} تومان` };
  }

  /** Usage of the last `days` days: subscription credits, or API-key spend + wallet balance. */
  async usage(mode: Mode, days = 14): Promise<UiUsage> {
    if (mode === "subscription") return normalizeIdeUsage(await this.json<IdeUsageResponse>(`/api/ide/usage?days=${days}`), days);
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
    return mode === "subscription" ? "/api/ide/chat/completions" : "/v1/chat/completions";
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
          const billing = ["credits_exhausted", "model_not_in_plan", "daily_limit", "insufficient_quota"].includes(code);
          throw new HooshiError(chunk.error.message || "خطا در دریافت پاسخ از مدل.", typeof chunk.error.code === "number" ? chunk.error.code : billing ? 402 : 502, code, billing ? "billing" : undefined);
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

export interface V1Models {
  data: { id: string; name?: string; type?: string; owned_by?: string; context_window?: number; max_output_tokens?: number; capabilities?: string[]; pricing?: Record<string, unknown> }[];
}

export function parseV1Models(r: V1Models): ModelInfo[] {
  return r.data
    .filter((m) => (m.type ?? "chat") === "chat")
    .map((m) => {
      const p = m.pricing ?? {};
      const input = Number(p.input ?? p.input_per_1m ?? NaN);
      const output = Number(p.output ?? p.output_per_1m ?? NaN);
      return {
        id: m.id,
        name: m.name ?? m.id,
        provider: m.owned_by ?? m.id.split("/")[0],
        allowed: true,
        contextWindow: m.context_window,
        maxOutput: m.max_output_tokens,
        capabilities: m.capabilities ?? [],
        hint: Number.isFinite(input) && Number.isFinite(output) ? `${fa(input)} / ${fa(output)} تومان در هر ۱M توکن` : undefined,
      };
    });
}
