// Network-error diagnostics for Node's fetch (undici). Pure: no vscode imports, unit-tested.

export interface NetworkDiagnosis {
  /** low-level code, e.g. ECONNRESET / UND_ERR_CONNECT_TIMEOUT / CERT_HAS_EXPIRED (or "unknown") */
  code: string;
  /** short Persian explanation for the user */
  message: string;
  /** true only when the request certainly never reached the server, so retrying cannot duplicate it */
  retrySafe: boolean;
}

/** Errors raised before a TCP/TLS connection existed: the request body was never sent. */
const NEVER_SENT = new Set(["UND_ERR_CONNECT_TIMEOUT", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]);

const EXPLAIN: Record<string, string> = {
  UND_ERR_CONNECT_TIMEOUT: "برقراری اتصال به سرور بیش از حد طول کشید (احتمالاً اینترنت ناپایدار، فیلترینگ یا پراکسی).",
  ETIMEDOUT: "زمان اتصال به سرور تمام شد.",
  UND_ERR_HEADERS_TIMEOUT: "سرور در زمان مقرر پاسخ نداد.",
  UND_ERR_BODY_TIMEOUT: "دریافت پاسخ از سرور متوقف ماند.",
  ECONNRESET: "اتصال در میانهٔ راه قطع شد (قطعی شبکه، پراکسی یا VPN).",
  UND_ERR_SOCKET: "اتصال شبکه به‌طور غیرمنتظره بسته شد.",
  EPIPE: "اتصال شبکه به‌طور غیرمنتظره بسته شد.",
  ENOTFOUND: "نام سرور پیدا نشد (DNS). اتصال اینترنت یا تنظیمات DNS را بررسی کنید.",
  EAI_AGAIN: "پاسخی از DNS دریافت نشد؛ اتصال اینترنت را بررسی کنید.",
  ECONNREFUSED: "سرور اتصال را نپذیرفت (آدرس API یا پراکسی را بررسی کنید).",
  ENETUNREACH: "شبکه در دسترس نیست؛ اتصال اینترنت را بررسی کنید.",
  EHOSTUNREACH: "سرور از این شبکه در دسترس نیست.",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "گواهی امنیتی (SSL) سرور تأیید نشد؛ احتمالاً یک پراکسی یا آنتی‌ویروس ترافیک HTTPS را رهگیری می‌کند.",
  SELF_SIGNED_CERT_IN_CHAIN: "گواهی امنیتی خودامضا در مسیر اتصال است؛ احتمالاً پراکسی یا آنتی‌ویروس ترافیک HTTPS را رهگیری می‌کند.",
  DEPTH_ZERO_SELF_SIGNED_CERT: "گواهی امنیتی سرور خودامضا است؛ احتمالاً پراکسی یا آنتی‌ویروس ترافیک HTTPS را رهگیری می‌کند.",
  ERR_TLS_CERT_ALTNAME_INVALID: "گواهی امنیتی با نام سرور مطابقت ندارد (احتمال رهگیری اتصال).",
};

function explain(code: string): string {
  if (EXPLAIN[code]) return EXPLAIN[code];
  if (code.startsWith("CERT_") || code.includes("CERT")) return "گواهی امنیتی (SSL) سرور معتبر نیست؛ ساعت سیستم و پراکسی/آنتی‌ویروس را بررسی کنید.";
  if (code.startsWith("ERR_TLS") || code.startsWith("ERR_SSL")) return "خطا در برقراری اتصال امن (TLS).";
  return "اتصال به سرور هوشی برقرار نشد.";
}

/** Walk `error.cause` chains and AggregateError.errors to find the first errno-like code. */
export function networkErrorCode(e: unknown, depth = 0): string | undefined {
  if (!e || typeof e !== "object" || depth > 6) return undefined;
  const err = e as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof err.code === "string" && err.code) return err.code;
  if (Array.isArray(err.errors)) {
    for (const x of err.errors) {
      const c = networkErrorCode(x, depth + 1);
      if (c) return c;
    }
  }
  return networkErrorCode(err.cause, depth + 1);
}

export function describeNetworkError(e: unknown): NetworkDiagnosis {
  const code = networkErrorCode(e) ?? "unknown";
  return { code, message: explain(code), retrySafe: NEVER_SENT.has(code) };
}

/** One-line technical detail for the log (messages only; never headers or bodies). */
export function errorChain(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; cur && i < 6; i++) {
    const x = cur as { name?: string; message?: string; code?: string; cause?: unknown };
    parts.push([x.name, x.code, x.message].filter(Boolean).join(" "));
    cur = x.cause;
  }
  return parts.join(" ← ");
}

/** The one-retry policy: only before anything was sent, and never after an abort. */
export function shouldRetry(e: unknown, attempt: number, aborted: boolean): boolean {
  if (aborted || attempt > 0) return false;
  if ((e as Error)?.name === "AbortError") return false;
  return describeNetworkError(e).retrySafe;
}

export const RETRY_DELAY_MS = 1200;
