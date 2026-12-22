// Hardened pure-JS PDF text & scan detector (no vscode dependency, unit-tested in test/).
// Uses unpdf's self-contained serverless PDF.js build with JS eval disabled, strict size/page/char/time limits,
// encrypted PDF detection, and scanned / broken-Persian-font detection for automatic visual fallback.
import { extractText, getDocumentProxy } from "unpdf";
import { DocumentExtraction, MAX_DOC_BYTES, MAX_DOC_CHARS, sniffPdf } from "./documents";

export const MAX_PDF_PAGES = 80;
export const PDF_PARSE_TIMEOUT_MS = 20_000;

export interface PdfExtractOptions {
  /** 1-based inclusive start page (default: 1) */
  startPage?: number;
  /** 1-based inclusive end page (default: startPage + MAX_PDF_PAGES - 1) */
  endPage?: number;
  /** max characters of extracted text returned (default: MAX_DOC_CHARS) */
  maxChars?: number;
}

/** Detect if a PDF declares encryption (`/Encrypt`) in its raw header/trailer. */
export function isEncryptedPdf(bytes: Uint8Array): boolean {
  // Check first 64KB and last 64KB (trailer / Encrypt dictionary lives in header or tail)
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 65536))).toString("latin1");
  const tail =
    bytes.length > 65536
      ? Buffer.from(bytes.subarray(Math.max(0, bytes.length - 65536))).toString("latin1")
      : "";
  const re = /\/Encrypt\b(?:\s+\d+\s+\d+\s+R|\s*<<)/;
  return re.test(head) || re.test(tail);
}

/** True when extracted text is too sparse or filled with broken glyph mappings (common in scanned or broken-CMap Persian PDFs). */
export function needsVisualPdfFallback(pageTexts: string[]): boolean {
  if (!pageTexts.length) return true;
  const joined = pageTexts.join("\n");
  const nonWs = joined.replace(/\s+/g, "");
  if (nonWs.length === 0) return true;

  // Average meaningful chars per page: scanned PDFs typically have 0 or only page numbers/headers
  const threshold = Math.min(90, pageTexts.length * 25);
  if (nonWs.length < threshold) return true;

  // Detect broken ToUnicode CMap (replacement chars U+FFFD or Private Use Area U+E000-U+F8FF)
  let bad = 0;
  for (let i = 0; i < nonWs.length; i++) {
    const c = nonWs.charCodeAt(i);
    if (c === 0xfffd || (c >= 0xe000 && c <= 0xf8ff) || c < 0x20) bad++;
  }
  return bad / nonWs.length > 0.22;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Extract page-by-page text from a PDF buffer safely with strict resource limits. */
export async function extractPdfDocument(bytes: Uint8Array, opts: PdfExtractOptions = {}): Promise<DocumentExtraction> {
  if (!sniffPdf(bytes)) {
    return { ok: false, kind: "pdf", error: "ساختار فایل PDF معتبر نیست." };
  }
  if (bytes.length > MAX_DOC_BYTES) {
    return {
      ok: false,
      kind: "pdf",
      error: `حجم فایل PDF بیش از سقف مجاز (${Math.round(MAX_DOC_BYTES / (1024 * 1024))} مگابایت) است.`,
    };
  }
  const declaresEncryption = isEncryptedPdf(bytes);

  const maxChars = Math.max(1000, opts.maxChars ?? MAX_DOC_CHARS);
  let proxy: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    // Copy into a clean Uint8Array because PDF.js may transfer/detach the underlying buffer
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    proxy = await withTimeout(
      getDocumentProxy(copy, {
        isEvalSupported: false,
        useSystemFonts: false,
        disableFontFace: true,
        verbosity: 0,
      }),
      PDF_PARSE_TIMEOUT_MS,
      "PDF open",
    );

    const totalPages = proxy.numPages;
    if (!totalPages || totalPages <= 0) {
      return { ok: false, kind: "pdf", error: "این فایل PDF صفحه‌ای ندارد." };
    }

    const start = Math.max(1, Math.min(totalPages, Math.floor(opts.startPage ?? 1)));
    const defaultEnd = Math.min(totalPages, start + MAX_PDF_PAGES - 1);
    const end = Math.max(start, Math.min(totalPages, Math.floor(opts.endPage ?? defaultEnd)));
    const pageList: number[] = [];
    for (let p = start; p <= end; p++) pageList.push(p);

    const extracted = await withTimeout(
      extractText(proxy, { pages: pageList, mergePages: false }),
      PDF_PARSE_TIMEOUT_MS,
      "PDF text extraction",
    );

    const pageTexts = Array.isArray(extracted.text) ? extracted.text : [String(extracted.text ?? "")];
    const visualNeeded = needsVisualPdfFallback(pageTexts);

    const sections: string[] = [];
    let usedChars = 0;
    let truncated = end < totalPages;
    let lastIncludedPage = start - 1;

    for (let i = 0; i < pageTexts.length; i++) {
      const pageNum = pageList[i];
      const cleaned = (pageTexts[i] ?? "").replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
      const block = cleaned ? `--- Page ${pageNum} ---\n${cleaned}` : `--- Page ${pageNum} ---\n[بدون متن قابل استخراج]`;
      if (usedChars + block.length > maxChars) {
        const rem = maxChars - usedChars;
        if (rem > 200) {
          sections.push(block.slice(0, rem) + "\n… [truncated]");
          lastIncludedPage = pageNum;
        }
        truncated = true;
        break;
      }
      sections.push(block);
      usedChars += block.length + 2;
      lastIncludedPage = pageNum;
    }

    const extractedPages = lastIncludedPage >= start ? `${start}-${lastIncludedPage}` : `${start}-${end}`;
    const text = sections.join("\n\n").trim();

    return {
      ok: true,
      kind: "pdf",
      text,
      pages: totalPages,
      extractedPages,
      truncated,
      needsVisualFallback: visualNeeded,
    };
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    const name = (err as Error)?.name ?? "";
    if (declaresEncryption || name === "PasswordException" || /password|encrypt/i.test(msg)) {
      return {
        ok: false,
        kind: "pdf",
        error: "این فایل PDF رمزنگاری‌شده است و امکان خواندن آن بدون رمز وجود ندارد؛ لطفاً نسخهٔ بدون رمز را ارسال کنید.",
      };
    }
    return {
      ok: false,
      kind: "pdf",
      error: `خواندن فایل PDF ناموفق بود (${msg.slice(0, 140)}).`,
    };
  } finally {
    const p = proxy as { destroy?: () => Promise<void>; cleanup?: () => Promise<void> } | undefined;
    if (p?.destroy) await p.destroy().catch(() => undefined);
    else if (p?.cleanup) await p.cleanup().catch(() => undefined);
  }
}
