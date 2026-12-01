import { config } from "./config";
import { readSse } from "./sse";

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

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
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
}

export interface ChatResult {
  content: string;
  reasoning: string;
  /** Hooshi billing metadata from the final chunk (credits or cost) */
  meta?: { model?: string; credits?: number; cost?: number; currency?: string };
  finishReason?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

export interface Delta {
  content?: string;
  reasoning?: string;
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

export class HooshiClient {
  constructor(
    private readonly credential: () => Promise<Credential | undefined>,
    private readonly onUnauthorized: (mode: Mode) => void,
  ) {}

  // ------------------------------------------------------------------ http

  private async request(path: string, init: RequestInit & { auth?: boolean } = {}): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "hooshi-vscode/0.1.0", ...(init.headers as Record<string, string>) };
    let cred: Credential | undefined;
    if (init.auth !== false) {
      cred = await this.credential();
      if (!cred) throw new HooshiError("ابتدا وارد حساب هوشی شوید.", 401, "not_signed_in", "signin");
      headers.Authorization = `Bearer ${cred.token}`;
    }
    if (init.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await fetch(config.apiBaseUrl() + path, { ...init, headers });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      throw new HooshiError(`اتصال به سرور هوشی برقرار نشد. اینترنت یا تنظیم پراکسی VS Code را بررسی کنید. (${(e as Error).message})`, 0, "network");
    }
    if (!res.ok) throw await this.toError(res, cred?.mode);
    return res;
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

  /** Validate an API key without storing it. */
  async checkApiKey(key: string): Promise<{ balance: number; minRequired: number }> {
    let res: Response;
    try {
      res = await fetch(config.apiBaseUrl() + "/v1/balance", { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } });
    } catch (e) {
      throw new HooshiError(`اتصال به سرور هوشی برقرار نشد: ${(e as Error).message}`, 0, "network");
    }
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
    });
  }

  /** Streaming chat completion. Resolves with the full text; throws HooshiError or AbortError. */
  async chatStream(mode: Mode, o: ChatOptions, onDelta: (d: Delta) => void): Promise<ChatResult> {
    const res = await this.request(this.chatPath(mode), { method: "POST", body: this.body(o, true), signal: o.signal, headers: { Accept: "text/event-stream", ...this.purposeHeaders(o) } });
    const out: ChatResult = { content: "", reasoning: "" };
    if (!res.body) throw new HooshiError("پاسخی از سرور دریافت نشد.", 502);
    for await (const data of readSse(res.body)) {
      if (data === "[DONE]") break;
      let chunk: StreamChunk;
      try {
        chunk = JSON.parse(data) as StreamChunk;
      } catch {
        continue;
      }
      if (chunk.error) {
        throw new HooshiError(chunk.error.message || "خطا در دریافت پاسخ از مدل.", typeof chunk.error.code === "number" ? chunk.error.code : 502, String(chunk.error.code ?? chunk.error.type ?? ""), chunk.error.code === "credits_exhausted" ? "billing" : undefined);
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
      if (delta.content || delta.reasoning) onDelta(delta);
      if (choice.finish_reason) out.finishReason = choice.finish_reason;
    }
    return out;
  }

  /** Non-streaming completion (inline suggestions, commit messages). */
  async complete(mode: Mode, o: ChatOptions): Promise<ChatResult> {
    const r = await this.json<{ choices?: { message?: { content?: string | null; reasoning_content?: string }; finish_reason?: string }[]; hooshi?: ChatResult["meta"] }>(
      this.chatPath(mode),
      { method: "POST", body: this.body(o, false), signal: o.signal, headers: this.purposeHeaders(o) },
    );
    const c = r.choices?.[0];
    return { content: c?.message?.content ?? "", reasoning: c?.message?.reasoning_content ?? "", meta: r.hooshi, finishReason: c?.finish_reason };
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
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ device_code: deviceCode }),
      });
    } catch {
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
  choices?: { delta?: { content?: string | null; reasoning_content?: string; reasoning?: string }; finish_reason?: string | null }[];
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
