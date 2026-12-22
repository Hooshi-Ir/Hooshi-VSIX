import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { Marked } from "marked";
import { getDocumentProxy } from "unpdf";
import { PERMISSION_MODES, SLASH_COMMANDS } from "../src/protocol";
import type { Effort, FromWebview, PermissionMode, ToWebview, UiMessage, UiState, UiSubagent, UiToolStep, UiUpdateInfo, UiUsage } from "../src/protocol";

declare function acquireVsCodeApi(): { postMessage(m: FromWebview): void; getState(): { draft?: string } | undefined; setState(s: { draft?: string }): void };

const vscode = acquireVsCodeApi();
const send = (m: FromWebview) => vscode.postMessage(m);

const LANGS = { bash, c, cpp, csharp, css, diff, dockerfile, go, java, javascript, json, kotlin, markdown, php, plaintext, python, ruby, rust, scss, shell, sql, swift, typescript, xml, yaml };
for (const [name, def] of Object.entries(LANGS)) hljs.registerLanguage(name, def);
hljs.registerAliases(["ts", "tsx"], { languageName: "typescript" });
hljs.registerAliases(["js", "jsx", "mjs", "cjs"], { languageName: "javascript" });
hljs.registerAliases(["py"], { languageName: "python" });
hljs.registerAliases(["sh", "zsh", "console"], { languageName: "bash" });
hljs.registerAliases(["html", "vue", "svg"], { languageName: "xml" });
hljs.registerAliases(["yml"], { languageName: "yaml" });
hljs.registerAliases(["cs", "c#"], { languageName: "csharp" });
hljs.registerAliases(["rs"], { languageName: "rust" });
hljs.registerAliases(["kt"], { languageName: "kotlin" });
hljs.registerAliases(["md"], { languageName: "markdown" });
hljs.registerAliases(["text", "txt"], { languageName: "plaintext" });

// ------------------------------------------------------------------ markdown

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

/** bare formatting tags models like to emit; no attributes, so nothing executable can slip through */
const SAFE_TAG = /^<\/?(kbd|br|sub|sup|b|i|strong|em|u|s|mark|small)\s*\/?>$/i;

/** code blocks of the current render, referenced from buttons by index */
let codeBlocks: { code: string; lang: string }[] = [];

const CODE_COPY_SVG = `<svg viewBox="0 0 24 24" class="code-ic" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const CODE_INSERT_SVG = `<svg viewBox="0 0 24 24" class="code-ic" aria-hidden="true"><path d="M15 10l-5 5-5-5"/><path d="M10 15V3"/><path d="M4 20h16"/></svg>`;
const CODE_APPLY_SVG = `<svg viewBox="0 0 24 24" class="code-ic" aria-hidden="true"><path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"/><path d="M19 16v6M16 19h6"/></svg>`;
const CODE_NEW_SVG = `<svg viewBox="0 0 24 24" class="code-ic" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M12 18v-6M9 15h6"/></svg>`;

const md = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    code({ text, lang }) {
      const language = (lang ?? "").trim().split(/\s+/)[0] ?? "";
      const i = codeBlocks.push({ code: text, lang: language }) - 1;
      let html: string;
      try {
        html = language && hljs.getLanguage(language) ? hljs.highlight(text, { language, ignoreIllegals: true }).value : hljs.highlightAuto(text).value;
      } catch {
        html = esc(text);
      }
      const lines = text.split("\n").length;
      return `<div class="code" dir="ltr"><div class="code-bar"><span class="code-meta"><span class="code-dots" aria-hidden="true"><i></i><i></i><i></i></span><span class="code-lang">${esc(language || "code")}</span><span class="code-lines">${lines}L</span></span><span class="code-actions">
<button data-act="copy" data-i="${i}" title="کپی در کلیپ‌بورد">${CODE_COPY_SVG}<span>کپی</span></button><button data-act="insert" data-i="${i}" title="درج در محل نشانگر">${CODE_INSERT_SVG}<span>درج</span></button><button data-act="apply" data-i="${i}" class="act-apply" title="نمایش تفاوت (Diff) و اعمال در فایل">${CODE_APPLY_SVG}<span>اعمال</span></button><button data-act="newFile" data-i="${i}" title="باز کردن در فایل جدید">${CODE_NEW_SVG}<span>فایل جدید</span></button>
</span></div><pre><code class="hljs">${html}</code></pre></div>`;
    },
    // model output is untrusted: never render raw HTML, except a few attribute-less formatting tags (<kbd>Ctrl</kbd>, <br>…)
    html({ text }) {
      return SAFE_TAG.test(text.trim()) ? text.trim().toLowerCase() : esc(text);
    },
  },
});

function renderMarkdown(src: string): string {
  return md.parse(src, { async: false }) as string;
}

// ------------------------------------------------------------------ pasted / dropped files

/** Extract files from a paste or drop DataTransfer (handles both `files` and `items` across Linux/macOS/Windows). */
function transferFiles(dt?: DataTransfer | null): File[] {
  if (!dt) return [];
  if (dt.files && dt.files.length > 0) return [...dt.files];
  const out: File[] = [];
  for (const item of [...(dt.items ?? [])]) {
    if (item.kind === "file") {
      const f = item.getAsFile();
      if (f) out.push(f);
    }
  }
  return out;
}

const MAX_PASTE_BYTES = 20 * 1024 * 1024; // 20 MB for documents/images
const IMAGE_COMPRESS_THRESHOLD = 1_400_000; // compress/resize images above ~1.4 MB
const MAX_IMAGE_SIDE = 2048; // sharp for Persian/English OCR while safe for relay limits
const MAX_IMAGE_SOURCE_DIM = 8192;
const MAX_IMAGE_SOURCE_PIXELS = 32_000_000;
const MAX_PDF_CANVAS_SIDE = 1500;
const MAX_PDF_CANVAS_PIXELS = 3_000_000;

function readFileAsBase64(f: Blob): Promise<string> {
  return new Promise<string>((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => resolve("");
    r.readAsDataURL(f);
  });
}

function isRasterImageFile(f: File): boolean {
  const mime = (f.type || "").toLowerCase();
  if (mime.includes("svg")) return false;
  if (mime.startsWith("image/")) return true;
  return /\.(png|jpe?g|gif|webp|bmp|avif|tiff?)$/i.test(f.name || "");
}

/**
 * Downscale/re-encode oversized or exotic raster images (e.g. 4K PNG, Windows BMP, TIFF, AVIF) to a clean,
 * EXIF-stripped JPEG via Chromium canvas so every model & VisionBridge reads text inside screenshots reliably.
 */
async function normalizeImageFile(f: File): Promise<{ name: string; mime: string; data: string } | { error: string } | undefined> {
  const mime = (f.type || "").toLowerCase();
  const isNative = mime === "image/png" || mime === "image/jpeg" || mime === "image/webp" || mime === "image/gif";
  const mustConvert = !isNative || /\.(bmp|avif|tiff?)$/i.test(f.name || "");
  if (mime === "image/gif" && f.size <= IMAGE_COMPRESS_THRESHOLD) return undefined;
  if (!mustConvert && f.size <= IMAGE_COMPRESS_THRESHOLD) return undefined;

  let bmp: ImageBitmap | undefined;
  try {
    bmp = await createImageBitmap(f);
    if (bmp.width <= 0 || bmp.height <= 0) return { error: `تصویر «${f.name || "پیوست"}» قابل خواندن نیست.` };
    if (bmp.width > MAX_IMAGE_SOURCE_DIM || bmp.height > MAX_IMAGE_SOURCE_DIM || bmp.width * bmp.height > MAX_IMAGE_SOURCE_PIXELS) {
      return { error: `ابعاد تصویر «${f.name || "پیوست"}» بیش از حد مجاز است و به دلایل امنیتی رد شد.` };
    }
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const outMime = "image/jpeg";
    const dataUrl = canvas.toDataURL(outMime, 0.88);
    const data = dataUrl.replace(/^data:[^,]*,/, "");
    const baseName = (f.name || `screenshot-${Date.now()}`).replace(/\.[^.]+$/, "");
    return { name: `${baseName}.jpg`, mime: outMime, data };
  } catch {
    return mustConvert ? { error: `فرمت تصویر «${f.name || "پیوست"}» پشتیبانی نمی‌شود؛ لطفاً با فرمت PNG یا JPG ذخیره کنید.` } : undefined;
  } finally {
    bmp?.close();
  }
}

async function sendFiles(files: File[]): Promise<void> {
  const out: { name: string; mime: string; data: string }[] = [];
  for (const [i, f] of files.entries()) {
    const mime = (f.type || "").toLowerCase();
    if (mime.includes("svg") || /\.svgz?$/i.test(f.name || "")) {
      send({ type: "fileRejected", reason: "فایل SVG به دلایل امنیتی پذیرفته نمی‌شود." });
      continue;
    }
    if (f.size > MAX_PASTE_BYTES) {
      send({ type: "fileRejected", reason: `حجم فایل «${f.name || "پیوست"}» بیشتر از سقف مجاز (${fa(Math.round(MAX_PASTE_BYTES / (1024 * 1024)))} مگابایت) است.` });
      continue;
    }
    if (isRasterImageFile(f)) {
      const normalized = await normalizeImageFile(f);
      if (normalized && "error" in normalized) {
        send({ type: "fileRejected", reason: normalized.error });
        continue;
      }
      if (normalized) {
        out.push(normalized);
        continue;
      }
    }
    const data = await readFileAsBase64(f);
    const ext = (f.type.split("/")[1] ?? "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "");
    if (data) out.push({ name: f.name || `screenshot-${Date.now()}-${i}.${ext}`, mime: f.type, data });
  }
  if (out.length) send({ type: "pasteFiles", files: out });
}

/** Extract file/workspace URIs dropped from VS Code Explorer (`text/uri-list`). */
function transferUris(dt?: DataTransfer | null): string[] {
  if (!dt) return [];
  const raw = dt.getData("text/uri-list") || dt.getData("ResourceURLs") || "";
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && /^(?:file|vscode-remote):/i.test(l));
}

/** Safely render up to `maxPages` pages of a scanned PDF to compressed JPEG images on an offscreen canvas. */
async function renderPdfPagesToJpeg(requestId: string, base64Data: string, maxPages: number): Promise<void> {
  let proxy: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    const bin = atob(base64Data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    proxy = await getDocumentProxy(bytes, {
      useSystemFonts: false,
      disableFontFace: true,
      verbosity: 0,
    });
    const limit = Math.min(Math.max(1, maxPages), 10, proxy.numPages);
    const pages: { page: number; dataUrl: string }[] = [];
    for (let p = 1; p <= limit; p++) {
      const page = await proxy.getPage(p);
      try {
        const baseVp = page.getViewport({ scale: 1 });
        let scale = Math.min(1.6, MAX_PDF_CANVAS_SIDE / Math.max(1, baseVp.width, baseVp.height));
        const pixels = baseVp.width * scale * (baseVp.height * scale);
        if (pixels > MAX_PDF_CANVAS_PIXELS) {
          scale *= Math.sqrt(MAX_PDF_CANVAS_PIXELS / pixels);
        }
        const vp = page.getViewport({ scale: Math.max(0.25, scale) });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(vp.width));
        canvas.height = Math.max(1, Math.round(vp.height));
        const ctx = canvas.getContext("2d");
        if (!ctx) continue;
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvas, canvasContext: ctx, viewport: vp }).promise;
        pages.push({ page: p, dataUrl: canvas.toDataURL("image/jpeg", 0.85) });
      } finally {
        page.cleanup();
      }
    }
    send({ type: "pdfRendered", requestId, pages });
  } catch (err) {
    send({ type: "pdfRendered", requestId, pages: [], error: (err as Error)?.message ?? "PDF render failed" });
  } finally {
    const p = proxy as { destroy?: () => Promise<void>; cleanup?: () => Promise<void> } | undefined;
    if (p?.destroy) await p.destroy().catch(() => undefined);
    else if (p?.cleanup) await p.cleanup().catch(() => undefined);
  }
}

/** Normalize an oversized or exotic raster image read from disk by the extension host. */
async function normalizeHostImage(requestId: string, name: string, mime: string, base64Data: string): Promise<void> {
  try {
    const bin = atob(base64Data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const file = new File([bytes], name, { type: mime });
    const res = await normalizeImageFile(file);
    if (res && "data" in res) {
      send({ type: "imageNormalized", requestId, dataUrl: `data:${res.mime};base64,${res.data}` });
    } else {
      send({ type: "imageNormalized", requestId, error: res && "error" in res ? res.error : undefined });
    }
  } catch (err) {
    send({ type: "imageNormalized", requestId, error: (err as Error)?.message });
  }
}

let toastTimer: number | undefined;
function showToast(level: "info" | "warn" | "error", text: string): void {
  const existing = document.getElementById("hooshi-toast");
  existing?.remove();
  clearTimeout(toastTimer);
  const el = h("div", { id: "hooshi-toast", class: `toast toast-${level}`, dir: "rtl" }, h("span", {}, text));
  const x = h("button", { class: "toast-x", title: "بستن" }, "✕");
  x.onclick = () => el.remove();
  el.append(x);
  (document.querySelector(".chat") ?? app).append(el);
  toastTimer = window.setTimeout(() => el.remove(), 7500);
}

// ------------------------------------------------------------------ state

let state: UiState | undefined;
let showHistory = false;
let showUsage = false;
/** the full «ایجنت‌ها» view is open */
let showAgents = false;
let usage: { data?: UiUsage; error?: string; loading?: boolean } = {};
/** tool steps the user expanded (kept across re-renders) */
const openSteps = new Set<string>();
const app = document.getElementById("app")!;

window.addEventListener("message", (e: MessageEvent<ToWebview>) => {
  const m = e.data;
  switch (m.type) {
    case "state":
      state = m.state;
      render();
      break;
    case "delta": {
      const msg = state?.messages[m.index];
      if (!msg) return;
      if (m.content) msg.content += m.content;
      if (m.reasoning) msg.reasoning = (msg.reasoning ?? "") + m.reasoning;
      scheduleMessage(m.index);
      break;
    }
    case "editor":
      if (state) {
        state.editorLabel = m.label;
        renderChips();
      }
      break;
    case "prefill": {
      const ta = document.querySelector<HTMLTextAreaElement>("#input");
      if (ta) {
        ta.value = ta.value ? `${ta.value}\n${m.text}` : m.text;
        ta.focus();
        autosize(ta);
        saveDraft();
      }
      break;
    }
    case "showHistory":
      showHistory = true;
      showUsage = false;
      showAgents = false;
      render();
      break;
    case "showUsage":
      showUsage = true;
      showHistory = false;
      showAgents = false;
      usage = { ...usage, loading: true };
      render();
      break;
    case "usage":
      usage = { data: m.data, error: m.error };
      if (showUsage) render();
      break;
    case "renderPdf":
      void renderPdfPagesToJpeg(m.requestId, m.data, m.maxPages);
      break;
    case "normalizeImage":
      void normalizeHostImage(m.requestId, m.name, m.mime, m.data);
      break;
    case "toast":
      showToast(m.level, m.text);
      break;
  }
});

// ------------------------------------------------------------------ rendering

function h(tag: string, attrs: Record<string, string | boolean | undefined> = {}, ...children: (Node | string | undefined | false)[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === "class") el.className = String(v);
    // CSP forbids style="" attributes; CSSOM assignment is allowed
    else if (k === "style") el.style.cssText = String(v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children) if (c !== undefined && c !== false) el.append(c);
  return el;
}

/**
 * The screen is built once and only its parts are refreshed. Rebuilding it on every state push used to
 * detach the composer's textarea from the document, which blurs it — that is why the caret jumped out of
 * the box while a reply streamed, when the language was switched, or when a menu was clicked.
 */
interface UiShell {
  root: HTMLElement;
  topbar: HTMLElement;
  tasks: HTMLElement;
  body: HTMLElement;
  plan: HTMLElement;
  agents: HTMLElement;
  footer: HTMLElement;
  reason: HTMLElement;
  modal: HTMLElement;
}
let uiShell: UiShell | undefined;

function render(): void {
  if (!state) return;
  if (composing) {
    pendingRender = true;
    return;
  }
  if (!state.signedIn) {
    uiShell = undefined;
    codeBlocks = [];
    const screen = signInScreen();
    const dlg = state.update?.showDialog ? updateDialog(state.update) : undefined;
    if (dlg) screen.append(dlg);
    app.replaceChildren(screen);
    return;
  }
  const list = document.getElementById("messages");
  const atBottom = nearBottom();
  const scrollTop = atBottom ? undefined : list?.scrollTop;
  const selected = selectionIn(list);

  if (!uiShell || !app.contains(uiShell.root)) {
    uiShell = buildShell();
    app.replaceChildren(uiShell.root);
    if (focusComposer) {
      focusComposer = false;
      inputElement().focus();
    }
  }
  codeBlocks = [];
  const bar = topBar(state);
  uiShell.topbar.replaceChildren(...bar.childNodes);
  const tasks = tasksBar(state);
  uiShell.tasks.replaceChildren(...(tasks ? [tasks] : []));
  uiShell.body.replaceChildren(showAgents ? agentsView2(state) : showUsage ? usagePanel() : showHistory ? historyPanel(state) : messagesView(state));
  const plan = planActions(state);
  uiShell.plan.replaceChildren(...(plan ? [plan] : []));
  uiShell.footer.replaceChildren(footer(state));
  updateComposer(state);
  const agents = agentsPanel(state);
  uiShell.agents.replaceChildren(...(agents ? [agents] : []));
  uiShell.reason.replaceChildren(...(!state.agent.enabled && state.agent.reason ? [agentReason(state)] : []));
  uiShell.modal.replaceChildren(...(state.update?.showDialog ? [updateDialog(state.update)] : []));
  renderChips();
  stickyKey = "";
  const next = document.getElementById("messages");
  if (next) next.scrollTop = scrollTop ?? next.scrollHeight;
  restoreSelection(selected);
  updateStickyPrompt();
}

/** The permanent frame: top bar, task bar, transcript, composer and footer live here and never move. */
function buildShell(): UiShell {
  const topbar = h("div", { class: "topbar", id: "topbar" });
  const tasks = h("div", { id: "tasks" });
  const body = h("div", { class: "chat-body", id: "body" });
  const plan = h("div", { id: "plan" });
  const agents = h("div", { id: "agents" });
  const reason = h("div", { id: "reason" });
  const footerSlot = h("div", { id: "footer" });
  const modal = h("div", { id: "update-modal" });
  const root = h("div", { class: "chat" }, topbar, tasks, body, plan, agents, buildComposer(), footerSlot, reason, modal);
  return { root, topbar, tasks, body, plan, agents, footer: footerSlot, reason, modal };
}

/** text selected in the transcript, kept across a rebuild (copying a reply while it streams) */
function selectionIn(root?: HTMLElement | null): { text: string; offset: number } | undefined {
  const sel = window.getSelection();
  if (!root || !sel || sel.isCollapsed || !sel.rangeCount) return undefined;
  const r = sel.getRangeAt(0);
  if (!root.contains(r.commonAncestorContainer)) return undefined;
  return { text: sel.toString(), offset: r.startOffset };
}

/** Best effort: find the same text again after the transcript was rebuilt. */
function restoreSelection(saved: { text: string; offset: number } | undefined): void {
  if (!saved?.text) return;
  const list = document.getElementById("messages");
  if (!list) return;
  const walker = document.createTreeWalker(list, NodeFilter.SHOW_TEXT);
  const needle = saved.text.slice(0, 40);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const i = (n.textContent ?? "").indexOf(needle);
    if (i < 0) continue;
    const range = document.createRange();
    range.setStart(n, i);
    range.setEnd(n, Math.min((n.textContent ?? "").length, i + saved.text.length));
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    return;
  }
}

// ------------------------------------------------------------------ media helpers

function mediaUrl(kind: "logo" | "mascotCode" | "mascotAgent" | "avatar"): string | undefined {
  return document.body.dataset[kind] || document.body.dataset.logo;
}

/** Mascot illustration element; uses Nano Banana poses seamlessly blended over the 3D stage. */
function mascotImg(kind: "logo" | "mascotCode" | "mascotAgent", cls = ""): HTMLElement | undefined {
  const src = mediaUrl(kind);
  return src ? h("img", { class: `logo-mark ${cls}`.trim(), src, alt: "", "aria-hidden": "true" }) : undefined;
}

function avatarImg(cls = "avatar"): HTMLElement | undefined {
  const src = mediaUrl("avatar");
  return src ? h("img", { class: cls, src, alt: "هوشی", width: "28", height: "28" }) : undefined;
}

/**
 * The 3D animated hero behind the welcome and empty-chat screens: an isometric neon-red floor grid,
 * a tilted orbit with glowing moons, a breathing halo and four floating glass tiles (all CSS 3D, no scripts).
 */
function heroStage(size: "lg" | "sm" = "lg"): HTMLElement {
  const NS = "http://www.w3.org/2000/svg";
  const tile = (cls: string, path: string) => {
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", path);
    svg.append(p);
    return h("div", { class: `hero-tile ${cls}` }, svg);
  };
  return h(
    "div",
    { class: `hero hero-${size}`, "aria-hidden": "true" },
    h("div", { class: "hero-glow" }),
    h("div", { class: "hero-floor" }),
    h(
      "div",
      { class: "hero-orbit" },
      h("div", { class: "hero-ring r1" }),
      h("div", { class: "hero-ring r2" }),
      h("div", { class: "hero-ring r3" }),
      h("div", { class: "hero-moon m1" }),
      h("div", { class: "hero-moon m2" }),
      h("div", { class: "hero-moon m3" }),
    ),
    // floating glass tiles: code, bolt, network, sparkle
    tile("t1", "m16 18 6-6-6-6M8 6l-6 6 6 6"),
    tile("t2", "M13 2 3 14h9l-1 8 10-12h-9l1-8z"),
    tile("t3", "M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9zM5 19l1 2 1-2 2-1-2-1-1-2-1 2-2 1z"),
    tile("t4", "M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9"),
  );
}

// ------------------------------------------------------------------ icons (inline SVG, stroke style)

const ICON_PATHS: Record<string, string> = {
  plus: "M12 5v14M5 12h14",
  slash: "M15 4 9 20",
  hand: "M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-6-2.4l-3.6-3.6a2 2 0 0 1 2.8-2.8L7 15",
  code: "m16 18 6-6-6-6M8 6l-6 6 6 6",
  plan: "M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01",
  bolt: "M13 2 3 14h9l-1 8 10-12h-9l1-8z",
  chat: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
  check: "M20 6 9 17l-5-5",
  history: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l4 2",
  chart: "M3 3v18h18M7 16v-4M12 16V8M17 16v-7",
  external: "M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
  newchat: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  upload: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h5",
  filePlus: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M12 18v-6M9 15h6",
  folder: "M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35",
  edit: "M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z",
  terminal: "m4 17 6-6-6-6M12 19h8",
  alert: "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01",
  network: "M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9",
  sparkle: "M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9zM5 19l1 2 1-2 2-1-2-1-1-2-1 2-2 1z",
  brain: "M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-2.04zM14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-2.04z",
  layers: "m12 2 10 5-10 5L2 7l10-5zM2 17l10 5 10-5M2 12l10 5 10-5",
  flask: "M9 3h6M10 3v5.4L5.2 17A2 2 0 0 0 7 20h10a2 2 0 0 0 1.8-3L14 8.4V3",
  bug: "m8 2 1.88 1.88M14.12 3.88 16 2M9 7.13v-1a3 3 0 1 1 6 0v1M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6M12 20v-9M6.53 9C4.6 8.8 3 7.1 3 5M6 13H2M3 21c0-2.1 1.7-3.9 3.8-4M20.97 5c0 2.1-1.6 3.8-3.5 4M22 13h-4M17.2 17c2.1.1 3.8 1.9 3.8 4",
  key: "m21 2-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4",
  user: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
  wallet: "M21 12V7H5a2 2 0 0 1 0-4h14v4M3 5v14a2 2 0 0 0 2 2h16v-5M18 12a2 2 0 0 0 0 4h4v-4z",
  arrowDown: "M12 5v14M19 12l-7 7-7-7",
  arrowUp: "M12 19V5M5 12l7-7 7 7",
  up: "M12 19V5M5 12l7-7 7 7",
  stop: "M7 7h10v10H7z",
  lock: "M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4",
  gauge: "M12 14l4-4M3.3 19a10 10 0 1 1 17.4 0",
  shield: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
  refresh: "M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15",
  back: "M19 12H5M12 19l-7-7 7-7",
  rocket: "M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09zM12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2zM9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5",
};

function icon(name: string, cls = "ic"): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", ICON_PATHS[name] ?? "");
  svg.append(p);
  return svg;
}

function iconButton(name: string, title: string, onClick: () => void, active = false): HTMLElement {
  const b = h("button", { class: `icon${active ? " active" : ""}`, title, "aria-label": title });
  b.append(icon(name));
  b.onclick = onClick;
  return b;
}

// ------------------------------------------------------------------ welcome / sign-in screen

function signInScreen(): HTMLElement {
  const btn1 = h("button", { class: "primary auth-btn" }, icon("sparkle", "ic"), h("span", {}, "ورود با حساب هوشی"));
  btn1.onclick = () => send({ type: "signIn" });

  const btn2 = h("button", { class: "secondary auth-btn" }, icon("key", "ic"), h("span", {}, "استفاده با کلید API"));
  btn2.onclick = () => send({ type: "useApiKey" });

  const badges = h(
    "div",
    { class: "welcome-badges" },
    h("span", { class: "w-badge" }, icon("sparkle", "ic"), "Claude · GPT · Gemini"),
    h("span", { class: "w-badge" }, icon("network", "ic"), "چند ایجنت موازی"),
    h("span", { class: "w-badge" }, icon("shield", "ic"), "بدون فیلترشکن"),
  );

  const card1 = h(
    "div",
    { class: "auth-card featured" },
    btn1,
    h("p", { class: "hint" }, "مصرف از همان سقف ۵ ساعته و هفتگی اشتراک وب‌اپ (تا ۳ دستگاه هم‌زمان). در مرورگر وارد می‌شوید و اتصال تأیید می‌شود."),
  );

  const card2 = h(
    "div",
    { class: "auth-card" },
    btn2,
    h("p", { class: "hint" }, "پرداخت تومانی به‌ازای مصرف از کیف پول API با کلید ", h("code", { dir: "ltr" }, "hk-…"), " بدون محدودیت پلن."),
  );

  return h(
    "div",
    { class: "welcome hero-wrap", dir: "rtl" },
    heroStage("lg"),
    h("div", { class: "mascot-halo" }, mascotImg("logo", "hero-mascot")),
    h("div", { class: "brand-lockup" }, h("div", { class: "logo" }, "هوشی"), h("span", { class: "brand-tag", dir: "ltr" }, "Hooshi AI")),
    h("p", { class: "welcome-sub" }, "دستیار و ایجنت هوشمند کدنویسی داخل VS Code"),
    badges,
    h("div", { class: "auth-cards" }, card1, card2),
  );
}

/** Agents still working on other conversations; a click jumps to that conversation. */
function tasksBar(s: UiState): HTMLElement | undefined {
  if (!s.tasks.length) return undefined;
  const rows = s.tasks.map((t) => {
    const mins = Math.max(0, Math.floor((Date.now() - t.startedAt) / 60000));
    const age = mins < 1 ? "الان" : `${fa(mins)} دقیقه`;
    const row = h(
      "button",
      { class: `task${t.waiting ? " waiting" : ""}`, title: t.waiting ? "منتظر تأیید شماست — برای دیدن ادامهٔ کار کلیک کنید" : "رفتن به این گفتگو" },
      h("span", { class: t.waiting ? "task-wait" : "task-spin", "aria-hidden": "true" }, t.waiting ? "⏸" : undefined),
      h("span", { class: "task-title", dir: "auto" }, t.title),
      h("span", { class: "task-meta" }, t.waiting ? "منتظر تأیید" : t.steps ? `${fa(t.steps)} مرحله · ${age}` : age),
    );
    row.onclick = () => send({ type: "loadConversation", id: t.conversationId });
    return row;
  });
  return h("div", { class: "tasks", dir: "rtl" }, h("div", { class: "tasks-head" }, icon("network", "ic"), h("span", {}, `${fa(s.tasks.length)} ایجنت پس‌زمینه در حال کار`)), ...rows);
}

// ---------------------------------------------------------------- the full agents view

const faDur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${fa(s)} ثانیه` : `${fa(Math.floor(s / 60))}:${String(s % 60).padStart(2, "0")} دقیقه`;
};

/**
 * The «ایجنت‌ها» panel: one card per agent with its task, live activity, files, report and result, grouped
 * by the spawn it came from, so the whole fan-out reads as one picture.
 */
function agentsView2(s: UiState): HTMLElement {
  const box = h("div", { class: "agents-view", id: "messages", dir: "rtl" });
  const close = h("button", { class: "back-pill" }, h("span", {}, "بازگشت به گفتگو"), icon("back", "ic"));
  close.onclick = () => {
    showAgents = false;
    render();
  };
  if (!s.agents.length) {
    box.append(h("div", { class: "panel-header" }, h("div", { class: "panel-title" }, icon("network", "ic"), h("span", {}, "مرکز ایجنت‌های موازی")), close));
    box.append(
      h(
        "div",
        { class: "agents-empty hero-wrap" },
        mascotImg("mascotAgent", "agent-mascot"),
        h("div", { class: "agents-empty-title" }, "ارکستراسیون چند ایجنت هم‌زمان"),
        h("p", { class: "hint" }, "وقتی کاری به چند بخش مستقل تقسیم شود (مثل بررسی چند ماژول، نوشتن تست‌ها یا ریفکتور موازی)، هوشی خودش تا ۸ ایجنت مستقل را هم‌زمان اجرا می‌کند و گزارش زندهٔ هر کدام را اینجا نمایش می‌دهد."),
      ),
    );
    return box;
  }
  const groups = new Map<string, UiSubagent[]>();
  for (const a of s.agents) {
    const k = a.group ?? a.id;
    groups.set(k, [...(groups.get(k) ?? []), a]);
  }
  const running = s.agents.filter((a) => a.status === "running" || a.status === "awaiting").length;
  const done = s.agents.filter((a) => a.status === "ok").length;
  const failed = s.agents.filter((a) => a.status === "error").length;

  const summaryBanner = h(
    "div",
    { class: "agents-hero-card" },
    mascotImg("mascotAgent", "agents-hero-img"),
    h(
      "div",
      { class: "agents-hero-info" },
      h("div", { class: "agents-hero-title" }, "ایجنت‌های این گفتگو"),
      h(
        "div",
        { class: "agents-hero-badges" },
        running ? h("span", { class: "status-pill run" }, `${fa(running)} در حال کار`) : undefined,
        h("span", { class: "status-pill ok" }, `${fa(done)} موفق`),
        failed ? h("span", { class: "status-pill err" }, `${fa(failed)} خطا`) : undefined,
      ),
    ),
    close,
  );
  box.append(summaryBanner);

  for (const agents of groups.values()) {
    const okCount = agents.filter((a) => a.status === "ok").length;
    const card = h(
      "div",
      { class: "agents-group" },
      h(
        "div",
        { class: "agents-group-head" },
        icon("network", "ic"),
        h("span", { class: "agents-group-title" }, `اجرای موازی · ${fa(agents.length)} ایجنت`),
        h("span", { class: "spacer" }),
        h("span", { class: "agents-count" }, `${fa(okCount)} از ${fa(agents.length)} کامل`),
      ),
    );
    for (const a of agents) {
      const iconSym = a.status === "ok" ? "✓" : a.status === "error" ? "✗" : a.status === "awaiting" ? "⏸" : "";
      const elapsed = a.startedAt ? (a.endedAt ?? Date.now()) - a.startedAt : 0;
      const head = h(
        "details",
        { class: `agent-card ${a.status}`, open: a.status === "running" || a.status === "awaiting" ? true : undefined },
        h(
          "summary",
          {},
          h("span", { class: `agent-icon ${a.status}` }, a.status === "running" ? h("span", { class: "mini-spin" }) : iconSym),
          h("span", { class: "agent-title", dir: "auto" }, a.title),
          h("span", { class: "spacer" }),
          a.files?.length ? h("span", { class: "agent-badge files" }, `${fa(a.files.length)} فایل`) : undefined,
          h("span", { class: "agent-badge" }, `${fa(a.steps)} گام`),
          elapsed ? h("span", { class: "agent-badge muted" }, faDur(elapsed)) : undefined,
        ),
      );
      if (a.task) head.append(h("div", { class: "agent-task" }, h("span", { class: "agent-label" }, "وظیفه"), h("div", { class: "agent-task-text", dir: "auto" }, a.task)));
      if (a.status === "running" && a.last) head.append(h("div", { class: "agent-now" }, h("span", { class: "agent-label" }, "در حال انجام"), h("div", { dir: "auto" }, a.last)));
      if (a.approval && a.approval.kind !== "edit") head.append(agentApproval(a.approval));
      if (a.files?.length) {
        head.append(
          h(
            "div",
            { class: "agent-block" },
            h("div", { class: "agent-label" }, "فایل‌های تغییرکرده"),
            h("div", { class: "agent-files" }, ...a.files.map((f) => h("span", { class: "chip static file-chip", dir: "ltr" }, icon("file", "ic chip-ic"), f))),
          ),
        );
      }
      if (a.report) {
        const repBox = h("div", { class: "agent-block" }, h("div", { class: "agent-label" }, a.status === "ok" ? "گزارش نهایی" : "نتیجه"));
        if (a.report.length > 40) {
          const mdDiv = h("div", { class: "markdown", dir: "auto" });
          mdDiv.innerHTML = renderMarkdown(a.report);
          repBox.append(h("details", { class: "agent-report" }, h("summary", {}, "نمایش گزارش کامل"), mdDiv));
        } else {
          repBox.append(h("div", { class: "agent-report-text", dir: "auto" }, a.report));
        }
        head.append(repBox);
      }
      if (a.model) head.append(h("div", { class: "agent-foot" }, h("span", { class: "hint inline" }, `مدل: ${a.model}`)));
      card.append(head);
    }
    box.append(card);
  }
  return box;
}

/** Encouraging, non-intrusive graphical dialog when a newer extension release is detected. */
function updateDialog(u: UiUpdateInfo): HTMLElement {
  const closeX = h("button", { class: "update-close", title: "بستن موقت" }, "✕");
  closeX.onclick = () => send({ type: "snoozeUpdate" });

  const updateBtn = h(
    "button",
    { class: "primary update-cta", disabled: u.installing },
    u.installing ? h("span", { class: "mini-spin light" }) : icon("rocket", "ic"),
    h("span", {}, u.installing ? "در حال دریافت و نصب نسخهٔ جدید…" : `به‌روزرسانی به نسخهٔ ${u.latestVersion}`),
  );
  updateBtn.onclick = () => send({ type: "updateNow" });

  const laterBtn = h("button", { class: "update-later", disabled: u.installing }, "یادآوری در نوبت بعد");
  laterBtn.onclick = () => send({ type: "snoozeUpdate" });

  // Smaller, quiet button so users never feel bothered
  const dismissBtn = h(
    "button",
    { class: "dismiss-update-btn", title: "این نسخه دیگر یادآوری نشود", disabled: u.installing },
    "دیگر نشان نده",
  );
  dismissBtn.onclick = () => send({ type: "dismissUpdate", version: u.latestVersion });

  const noteItems = u.notes
    ? u.notes
        .split("\n")
        .filter(Boolean)
        .map((line) => h("li", { dir: "auto" }, line))
    : undefined;

  const card = h(
    "div",
    { class: "update-dialog", dir: "rtl", role: "dialog", "aria-labelledby": "update-title" },
    closeX,
    h("div", { class: "update-glow", "aria-hidden": "true" }),
    h("div", { class: "update-mascot-wrap" }, mascotImg("logo", "update-mascot")),
    h(
      "div",
      { class: "update-ver-pill", dir: "ltr" },
      h("span", { class: "ver-old" }, `v${u.currentVersion}`),
      h("span", { class: "ver-arrow" }, "→"),
      h("span", { class: "ver-new" }, `v${u.latestVersion}`),
    ),
    h("h3", { class: "update-title", id: "update-title" }, "نسخهٔ جدید هوشی منتشر شد!"),
    h(
      "p",
      { class: "update-desc" },
      "برای تجربهٔ بالاترین سرعت، جدیدترین مدل‌ها و بهبودهای ایجنت کدنویسی، پیشنهاد می‌کنیم همین حالا هوشی را به‌روزرسانی کنید.",
    ),
    noteItems?.length ? h("ul", { class: "update-notes" }, ...noteItems) : undefined,
    updateBtn,
    h("div", { class: "update-sub-actions" }, laterBtn, dismissBtn),
  );

  const backdrop = h("div", { class: "update-backdrop" }, card);
  backdrop.onclick = (e) => {
    if (e.target === backdrop && !u.installing) send({ type: "snoozeUpdate" });
  };
  return backdrop;
}

function topBar(s: UiState): HTMLElement {
  const brandBtn = h(
    "button",
    { class: `topbar-brand${s.busy ? " busy" : ""}`, title: "بازگشت به گفتگوی فعلی" },
    h("span", { class: "topbar-avatar-wrap" }, avatarImg("topbar-avatar"), s.busy ? h("span", { class: "live-ring" }) : undefined),
    h("span", { class: "topbar-title" }, "هوشی"),
    s.busy ? h("span", { class: "topbar-live-pill" }, "در حال کار") : undefined,
  );
  brandBtn.onclick = () => {
    if (showUsage || showHistory || showAgents) {
      showUsage = false;
      showHistory = false;
      showAgents = false;
      render();
    }
  };

  const bar = h("div", { class: "topbar", dir: "rtl" }, brandBtn, h("span", { class: "spacer" }));
  if (s.update && !s.update.showDialog) {
    const updPill = h(
      "button",
      { class: "topbar-update-pill", title: `نسخهٔ ${s.update.latestVersion} آمادهٔ نصب است` },
      icon("arrowUp", "ic"),
      h("span", { dir: "ltr" }, `v${s.update.latestVersion}`),
    );
    updPill.onclick = () => send({ type: "openUpdateDialog" });
    bar.append(updPill);
  }
  bar.append(
    iconButton(
      "network",
      "مرکز ایجنت‌های موازی",
      () => {
        showAgents = !showAgents;
        showUsage = false;
        showHistory = false;
        render();
      },
      showAgents,
    ),
    iconButton(
      "chart",
      "مصرف و سقف پلن / کیف پول API",
      () => {
        showUsage = !showUsage;
        showHistory = false;
        showAgents = false;
        if (showUsage) {
          usage = { ...usage, loading: true };
          send({ type: "loadUsage" });
        }
        render();
      },
      showUsage,
    ),
    iconButton(
      "history",
      "تاریخچهٔ گفتگوها",
      () => {
        showHistory = !showHistory;
        showUsage = false;
        showAgents = false;
        render();
      },
      showHistory,
    ),
  );
  if (document.body.classList.contains("view")) bar.append(iconButton("external", "باز کردن در تب ویرایشگر", () => send({ type: "openInEditor" })));

  const newBtn = h("button", { class: "newchat-btn", title: "گفتگوی جدید" }, icon("plus", "ic"), h("span", {}, "جدید"));
  newBtn.onclick = () => {
    showHistory = false;
    showUsage = false;
    showAgents = false;
    send({ type: "newChat" });
  };
  bar.append(newBtn);
  return bar;
}

function historyPanel(s: UiState): HTMLElement {
  const close = h("button", { class: "back-pill" }, h("span", {}, "بازگشت"), icon("back", "ic"));
  close.onclick = () => {
    showHistory = false;
    render();
  };
  const items = s.history.map((c) => {
    const del = h("button", { class: "icon small history-del", title: "حذف گفتگو" }, "✕");
    del.onclick = (e) => {
      e.stopPropagation();
      send({ type: "deleteConversation", id: c.id });
    };
    const row = h(
      "div",
      { class: `history-item${c.id === s.conversationId ? " active" : ""}`, dir: "auto" },
      h("span", { class: "history-ic" }, icon("chat", "ic")),
      h(
        "div",
        { class: "history-body" },
        h("span", { class: "title" }, c.title),
        h("span", { class: "date" }, new Date(c.updatedAt).toLocaleDateString("fa-IR", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })),
      ),
      del,
    );
    row.onclick = () => {
      showHistory = false;
      send({ type: "loadConversation", id: c.id });
    };
    return row;
  });
  return h(
    "div",
    { class: "history", id: "messages", dir: "rtl" },
    h("div", { class: "panel-header" }, h("div", { class: "panel-title" }, icon("history", "ic"), h("span", {}, "گفتگوهای این پروژه")), close),
    ...(items.length ? items : [h("div", { class: "empty-card" }, h("p", { class: "hint" }, "هنوز گفتگویی در این پروژه ذخیره نشده است."))]),
  );
}

const EFFORT_OPTIONS: [Effort, string][] = [
  ["auto", "خودکار"],
  ["low", "کم"],
  ["medium", "متوسط"],
  ["high", "زیاد"],
  ["xhigh", "خیلی زیاد"],
];
const effortLabel = (e: Effort) => EFFORT_OPTIONS.find(([v]) => v === e)?.[1] ?? e;

const fa = (n: number, digits = 0) => n.toLocaleString("fa-IR", { maximumFractionDigits: digits });

/** "۲ ساعت و ۱۰ دقیقه" until an ISO time. */
function untilText(iso: string): string | undefined {
  const m = Math.max(1, Math.ceil((Date.parse(iso) - Date.now()) / 60000));
  if (!Number.isFinite(m)) return undefined;
  const d = Math.floor(m / 1440), hh = Math.floor((m % 1440) / 60), mm = m % 60;
  return [d ? `${fa(d)} روز` : "", hh ? `${fa(hh)} ساعت` : "", d === 0 && mm ? `${fa(mm)} دقیقه` : ""].filter(Boolean).join(" و ");
}

/** SVG circular radial progress ring for plan limits (CSP-clean, zero inline style attributes). */
function radialGauge(percent: number, warn: boolean): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const pct = Math.max(0, Math.min(100, percent));
  const R = 28;
  const C = 2 * Math.PI * R;
  const offset = C * (1 - pct / 100);
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 72 72");
  svg.setAttribute("class", `radial-gauge${warn ? " warn" : ""}`);

  const track = document.createElementNS(NS, "circle");
  track.setAttribute("cx", "36");
  track.setAttribute("cy", "36");
  track.setAttribute("r", String(R));
  track.setAttribute("class", "radial-track");

  const arc = document.createElementNS(NS, "circle");
  arc.setAttribute("cx", "36");
  arc.setAttribute("cy", "36");
  arc.setAttribute("r", String(R));
  arc.setAttribute("stroke-dasharray", C.toFixed(2));
  arc.setAttribute("stroke-dashoffset", offset.toFixed(2));
  arc.setAttribute("transform", "rotate(-90 36 36)");
  arc.setAttribute("class", "radial-arc");

  const txt = document.createElementNS(NS, "text");
  txt.setAttribute("x", "36");
  txt.setAttribute("y", "40");
  txt.setAttribute("text-anchor", "middle");
  txt.setAttribute("class", "radial-text");
  txt.textContent = `${fa(pct, pct < 10 && pct > 0 ? 1 : 0)}٪`;

  svg.append(track, arc, txt);
  return svg;
}

function usagePanel(): HTMLElement {
  const box = h("div", { class: "usage", id: "messages", dir: "rtl" });
  const close = h("button", { class: "back-pill" }, h("span", {}, "بازگشت"), icon("back", "ic"));
  close.onclick = () => {
    showUsage = false;
    render();
  };
  const refresh = h("button", { class: "icon", title: "به‌روزرسانی" }, icon("refresh", "ic"));
  refresh.onclick = () => {
    usage = { ...usage, loading: true };
    send({ type: "loadUsage" });
    render();
  };
  box.append(
    h(
      "div",
      { class: "panel-header" },
      h("div", { class: "panel-title" }, icon("chart", "ic"), h("span", {}, state?.mode === "apikey" ? "مصرف و کیف پول API" : "داشبورد مصرف و اشتراک")),
      h("div", { class: "row" }, refresh, close),
    ),
  );
  if (usage.loading && !usage.data) {
    box.append(h("div", { class: "empty-card" }, h("div", { class: "typing" }, h("span"), h("span"), h("span")), h("p", { class: "hint" }, "در حال دریافت آمار مصرف…")));
    return box;
  }
  if (usage.error) {
    box.append(h("div", { class: "error" }, `⚠️ ${usage.error}`));
    return box;
  }
  const u = usage.data;
  if (!u) return box;
  const unit = u.unit;
  const sub = u.mode === "account" && !!u.windows;
  if (sub && u.windows) {
    const up = h("button", { class: "primary small" }, "ارتقای پلن");
    up.onclick = () => send({ type: "openBilling" });
    const winCard = (label: string, w: { usedPercent: number; resetsAt?: string }) => {
      const until = w.usedPercent > 0 && w.resetsAt ? untilText(w.resetsAt) : undefined;
      return h(
        "div",
        { class: "gauge-card" },
        radialGauge(w.usedPercent, w.usedPercent >= 85),
        h(
          "div",
          { class: "gauge-info" },
          h("div", { class: "gauge-label" }, label),
          h("div", { class: "bar", title: `${fa(w.usedPercent, 1)}٪ مصرف‌شده` }, h("div", { class: `bar-fill${w.usedPercent >= 90 ? " low" : ""}`, style: `width:${Math.min(100, w.usedPercent).toFixed(1)}%` })),
          h("div", { class: "gauge-sub" }, until ? `شارژ مجدد: ${until}` : "ظرفیت کاملاً آزاد"),
        ),
      );
    };
    box.append(
      h(
        "div",
        { class: "card plan-card" },
        h("div", { class: "row plan-head" }, h("div", { class: "plan-badge" }, icon("sparkle", "ic"), h("strong", {}, `اشتراک ${u.plan ?? "هوشی"}`)), h("span", { class: "spacer" }), up),
        h("div", { class: "gauges-grid" }, winCard("سقف ۵ ساعته", u.windows.fiveHour), winCard("سقف هفتگی", u.windows.week)),
        u.low ? h("div", { class: "hint inline warn" }, "⚠️ سقف مصرف پلن نزدیک به پر شدن است.") : undefined,
      ),
    );
  }
  if (u.balance != null) {
    const charge = h("button", { class: "primary small" }, "شارژ کیف پول");
    charge.onclick = () => send({ type: "openBilling" });
    box.append(
      h(
        "div",
        { class: "card wallet-card" },
        h(
          "div",
          { class: "row" },
          h(
            "div",
            { class: "wallet-info" },
            h("span", { class: "wallet-label" }, "موجودی کیف پول API"),
            h("strong", { class: "wallet-amount" }, `${fa(u.balance)} تومان`),
          ),
          h("span", { class: "spacer" }),
          charge,
        ),
        u.low ? h("div", { class: "hint inline warn" }, "⚠️ موجودی کیف پول کم است؛ برای ادامهٔ استفاده آن را شارژ کنید.") : undefined,
      ),
    );
  }
  box.append(
    h(
      "div",
      { class: "stats" },
      stat("bolt", "درخواست‌ها", fa(u.totals.requests)),
      stat("arrowDown", "توکن ورودی", fa(u.totals.inputTokens)),
      stat("arrowUp", "توکن خروجی", fa(u.totals.outputTokens)),
      sub ? undefined : stat("wallet", `هزینه (${unit})`, fa(u.totals.amount)),
    ),
  );
  box.append(h("div", { class: "card chart-card" }, h("div", { class: "section-title" }, `روند مصرف ${fa(u.days)} روز گذشته`), dailyChart(u)));
  if (u.byModel.length) {
    const maxAmt = Math.max(1, ...u.byModel.map((x) => x.amount || x.requests));
    const table = h(
      "table",
      { class: "models-table" },
      h("thead", {}, h("tr", {}, h("th", {}, "مدل"), h("th", {}, "درخواست"), h("th", {}, "توکن (ورودی/خروجی)"), h("th", {}, unit))),
    );
    const body = h("tbody");
    for (const m of u.byModel) {
      const ratio = Math.min(100, Math.round(((m.amount || m.requests) / maxAmt) * 100));
      body.append(
        h(
          "tr",
          {},
          h(
            "td",
            { dir: "ltr", class: "model" },
            h("div", { class: "model-cell-name" }, m.model.split("/").pop() ?? m.model),
            h("div", { class: "model-mini-bar" }, h("span", { style: `width:${ratio}%` })),
          ),
          h("td", {}, fa(m.requests)),
          h("td", {}, `${fa(m.inputTokens)} / ${fa(m.outputTokens)}`),
          h("td", { class: "amt-cell" }, fa(m.amount)),
        ),
      );
    }
    table.append(body);
    box.append(h("div", { class: "card" }, h("div", { class: "section-title" }, "تفکیک مصرف مدل‌ها"), table));
  } else {
    box.append(h("p", { class: "hint" }, "در این بازه مصرفی ثبت نشده است."));
  }
  if (state?.session) box.append(h("p", { class: "hint session-foot" }, state.session));
  return box;
}

function stat(icName: string, label: string, value: string): HTMLElement {
  return h(
    "div",
    { class: "stat" },
    h("div", { class: "stat-ic" }, icon(icName, "ic")),
    h("div", { class: "stat-value" }, value),
    h("div", { class: "stat-label" }, label),
  );
}

/** Gradient SVG bar chart with subtle horizontal gridlines. */
function dailyChart(u: UiUsage): HTMLElement {
  const NS = "http://www.w3.org/2000/svg";
  const W = 300, H = 96, pad = 2.5;
  const max = Math.max(1, ...u.daily.map((d) => d.amount));
  const bw = W / Math.max(1, u.daily.length);
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H + 16}`);
  svg.setAttribute("class", "chart");
  svg.setAttribute("role", "img");
  svg.setAttribute("dir", "ltr");

  const defs = document.createElementNS(NS, "defs");
  const grad = document.createElementNS(NS, "linearGradient");
  grad.setAttribute("id", "hooshi-bar-grad");
  grad.setAttribute("x1", "0");
  grad.setAttribute("y1", "0");
  grad.setAttribute("x2", "0");
  grad.setAttribute("y2", "1");
  const s1 = document.createElementNS(NS, "stop");
  s1.setAttribute("offset", "0%");
  s1.setAttribute("stop-color", "#fb7185");
  const s2 = document.createElementNS(NS, "stop");
  s2.setAttribute("offset", "100%");
  s2.setAttribute("stop-color", "#be123c");
  grad.append(s1, s2);
  defs.append(grad);
  svg.append(defs);

  // Subtle horizontal gridlines
  for (const frac of [0.25, 0.5, 0.75]) {
    const gl = document.createElementNS(NS, "line");
    gl.setAttribute("x1", "0");
    gl.setAttribute("x2", String(W));
    gl.setAttribute("y1", String(Math.round(H * frac) + 0.5));
    gl.setAttribute("y2", String(Math.round(H * frac) + 0.5));
    gl.setAttribute("class", "chart-grid");
    svg.append(gl);
  }

  u.daily.forEach((d, i) => {
    const bh = d.amount > 0 ? Math.max(3, (d.amount / max) * (H - 4)) : 0;
    const r = document.createElementNS(NS, "rect");
    r.setAttribute("x", String(i * bw + pad));
    r.setAttribute("y", String(H - bh));
    r.setAttribute("width", String(Math.max(2, bw - pad * 2)));
    r.setAttribute("height", String(bh));
    r.setAttribute("rx", "3");
    r.setAttribute("fill", "url(#hooshi-bar-grad)");
    r.setAttribute("class", "chart-bar");
    const t = document.createElementNS(NS, "title");
    t.textContent = `${new Date(d.date + "T00:00:00Z").toLocaleDateString("fa-IR")}: ${fa(d.amount, 1)} ${u.unit} · ${fa(d.requests)} درخواست`;
    r.append(t);
    svg.append(r);
  });

  const base = document.createElementNS(NS, "line");
  base.setAttribute("x1", "0");
  base.setAttribute("x2", String(W));
  base.setAttribute("y1", String(H + 0.5));
  base.setAttribute("y2", String(H + 0.5));
  base.setAttribute("class", "chart-axis");
  svg.append(base);

  for (const [i, anchor] of [[0, "start"], [u.daily.length - 1, "end"]] as const) {
    const d = u.daily[i];
    if (!d) continue;
    const label = document.createElementNS(NS, "text");
    label.setAttribute("x", String(anchor === "start" ? 0 : W));
    label.setAttribute("y", String(H + 13));
    label.setAttribute("text-anchor", anchor);
    label.setAttribute("class", "chart-label");
    label.textContent = new Date(d.date + "T00:00:00Z").toLocaleDateString("fa-IR", { month: "short", day: "numeric" });
    svg.append(label);
  }
  const wrap = h("div", { class: "chart-wrap" });
  wrap.append(svg);
  wrap.append(h("div", { class: "hint inline" }, `اوج مصرف روزانه: ${fa(max)} ${u.unit}`));
  return wrap;
}

const SUGGESTIONS: { icon: string; title: string; prompt: string }[] = [
  { icon: "layers", title: "معماری پروژه", prompt: "این پروژه چه کاری انجام می‌دهد؟" },
  { icon: "code", title: "توضیح هوشمند کد", prompt: "کد انتخاب‌شده را توضیح بده" },
  { icon: "flask", title: "نوشتن تست واحد", prompt: "برای این فایل تست بنویس" },
  { icon: "bug", title: "شکار باگ‌ها", prompt: "باگ‌های احتمالی این فایل را پیدا کن" },
];

function messagesView(s: UiState): HTMLElement {
  const list = h("div", { class: "messages", id: "messages" });
  if (!s.messages.length) {
    const cards = SUGGESTIONS.map((item) => {
      const b = h(
        "button",
        { class: "suggestion" },
        h("span", { class: "sug-ic" }, icon(item.icon, "ic")),
        h(
          "span",
          { class: "sug-body" },
          h("span", { class: "sug-title" }, item.title),
          h("span", { class: "sug-desc" }, item.prompt),
        ),
      );
      b.onclick = () => send({ type: "send", text: item.prompt });
      return b;
    });
    list.append(
      h(
        "div",
        { class: "empty hero-wrap", dir: "rtl" },
        heroStage("sm"),
        h("div", { class: "mascot-halo small" }, mascotImg("mascotCode", "small coding-mascot")),
        h("div", { class: "logo small" }, "چطور کمکتان کنم؟"),
        h("p", { class: "empty-sub" }, "از هوشی بپرسید یا ویرایش پروژه را به عامل بسپارید؛ فایل باز خودکار پیوست می‌شود."),
        h("div", { class: "suggestions-grid" }, ...cards),
      ),
    );
  }
  s.messages.forEach((m, i) => list.append(messageView(m, i, i === s.messages.length - 1)));
  if (s.compacting) list.append(h("div", { class: "marker compacting-banner" }, h("span", { class: "mini-spin" }), "در حال خلاصه‌سازی هوشمند گفتگو…"));
  list.addEventListener("click", onMessageClick);
  list.addEventListener("scroll", scheduleSticky, { passive: true });
  return h("div", { class: "chat-body" }, h("div", { class: "sticky-prompt", id: "stickyPrompt" }), list);
}

// ---------------------------------------------- pinned prompt above the transcript

let stickyIndex = -1;
let stickyOpen = false;
let stickyKey = "";
let stickyFrame = 0;

/** scroll fires far more often than the screen repaints; one measurement per frame is plenty */
function scheduleSticky(): void {
  stickyFrame ||= requestAnimationFrame(() => {
    stickyFrame = 0;
    updateStickyPrompt();
  });
}

/**
 * Keeps the user prompt that has scrolled past the top edge pinned there; scrolling further up swaps it
 * for the prompt before it. Nothing is pinned while the current prompt is still fully in view.
 */
function updateStickyPrompt(): void {
  const list = document.getElementById("messages");
  const bar = document.getElementById("stickyPrompt");
  if (!list || !bar || !state) return;
  const edge = list.getBoundingClientRect().top;
  let found = -1;
  for (const el of list.querySelectorAll<HTMLElement>(".msg.user")) {
    if (el.getBoundingClientRect().top >= edge) break;
    found = Number(el.dataset.index);
  }
  const m = found >= 0 ? state.messages[found] : undefined;
  if (!m?.content) {
    if (stickyKey) bar.replaceChildren();
    stickyKey = "";
    stickyIndex = -1;
    stickyOpen = false;
    bar.classList.remove("visible");
    return;
  }
  if (found !== stickyIndex) {
    stickyIndex = found;
    stickyOpen = false;
  }
  bar.classList.add("visible");
  if (stickyKey === `${found}|${stickyOpen}`) return;
  stickyKey = `${found}|${stickyOpen}`;
  bar.replaceChildren(stickyPromptBody(m, found));
}

function stickyPromptBody(m: UiMessage, index: number): HTMLElement {
  const long = m.content.length > 140 || m.content.includes("\n");
  const text = h("div", { class: `sticky-text${stickyOpen ? " open" : ""}`, dir: "auto", title: "رفتن به این پیام" }, m.content);
  text.onclick = () => {
    document.getElementById("messages")?.querySelector<HTMLElement>(`.msg[data-index="${index}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
  };
  const body = h("div", { class: "sticky-inner" }, text);
  if (long) {
    const btn = h("button", { class: "sticky-toggle" }, stickyOpen ? "نمایش کمتر" : "نمایش بیشتر");
    btn.onclick = () => {
      stickyOpen = !stickyOpen;
      stickyKey = "";
      updateStickyPrompt();
    };
    body.append(btn);
  }
  return body;
}

function messageView(m: UiMessage, index: number, last: boolean): HTMLElement {
  if (m.kind === "summary") {
    const det = h(
      "details",
      { class: "marker summary" },
      h("summary", {}, icon("layers", "ic"), h("span", {}, `تاریخچه فشرده شد${m.compact ? ` (≈${fa(m.compact.before)} ← ≈${fa(m.compact.after)} توکن)` : ""}`)),
      h("div", { class: "markdown", dir: "auto" }),
    );
    (det.querySelector(".markdown") as HTMLElement).innerHTML = renderMarkdown(m.content);
    const el = h("div", { class: "msg summary", "data-index": String(index) });
    el.append(det);
    return el;
  }
  const el = h("div", { class: `msg ${m.role}${m.pending ? " is-pending" : ""}`, "data-index": String(index) });
  if (m.role === "assistant") {
    const curModel = state?.models.find((x) => x.id === state?.model)?.name ?? state?.model.split("/").pop() ?? "Hooshi";
    el.append(
      h(
        "div",
        { class: "assistant-head", dir: "rtl" },
        h("span", { class: `msg-avatar-wrap${m.pending ? " pulsing" : ""}` }, avatarImg("msg-avatar")),
        h("span", { class: "assistant-name" }, "هوشی"),
        h("span", { class: "assistant-model", dir: "ltr" }, m.meta ? m.meta.split("·")[0].trim() : curModel),
      ),
    );
  }
  if (m.pictures?.length) el.append(h("div", { class: "msg-pictures" }, ...m.pictures.map((src) => h("img", { class: "msg-picture", src, alt: "", dir: "ltr" }))));
  if (m.context?.length) el.append(h("div", { class: "msg-context" }, ...m.context.map((c) => h("span", { class: "chip static file-chip", dir: "ltr" }, icon("file", "ic chip-ic"), c))));
  el.append(messageBody(m, last));
  if (m.queued) el.append(h("div", { class: "meta queued" }, "⏳ در صف ارسال پس از پایان مرحلهٔ فعلی"));
  return el;
}

function messageBody(m: UiMessage, last: boolean): HTMLElement {
  const body = h("div", { class: "msg-body" });
  if (m.role === "user") {
    body.append(h("div", { class: "text", dir: "auto" }, m.content));
    return body;
  }
  if (m.notice) body.append(h("div", { class: "notice", dir: "rtl" }, icon("sparkle", "ic"), h("span", {}, m.notice)));
  if (m.reasoning && state?.showReasoning !== false) {
    const thinkingNow = m.pending && !m.content;
    const det = h(
      "details",
      { class: `reasoning${thinkingNow ? " active" : ""}`, open: thinkingNow ? true : undefined },
      h("summary", {}, icon("brain", "ic"), h("span", {}, thinkingNow ? "در حال استدلال و تفکر…" : "روند فکر کردن مدل")),
      h("div", { class: "text", dir: "auto" }, m.reasoning),
    );
    body.append(det);
  }
  if (m.steps?.length) body.append(stepsView(m.steps));
  if (m.content) {
    const content = h("div", { class: "markdown", dir: "auto" });
    content.innerHTML = renderMarkdown(m.content);
    body.append(content);
  }
  if (m.pending && !m.content && !m.reasoning && !m.steps?.length) {
    body.append(h("div", { class: "typing-pill", dir: "rtl" }, h("div", { class: "typing" }, h("span"), h("span"), h("span")), h("span", { class: "typing-label" }, "در حال آماده‌سازی پاسخ…")));
  }
  if (m.error) {
    const err = h("div", { class: "error", dir: "rtl" }, icon("alert", "ic err-ic"), h("span", { class: "err-text" }, m.error));
    if (m.errorAction === "update") {
      err.append(h("span", { class: "hint inline" }, "افزونه را از بخش Extensions به‌روزرسانی کنید."));
    } else if (m.errorAction === "billing") {
      const b = h("button", { class: "link-btn" }, state?.mode === "apikey" ? "شارژ کیف پول API" : "ارتقای پلن");
      b.onclick = () => send({ type: "openBilling" });
      err.append(b);
    } else if (m.errorAction === "signin") {
      const b = h("button", { class: "link-btn" }, "ورود دوباره");
      b.onclick = () => send({ type: "signIn" });
      err.append(b);
    }
    if (last) {
      const r = h("button", { class: "link-btn" }, "تلاش دوباره");
      r.onclick = () => send({ type: "retry" });
      err.append(r);
    }
    body.append(err);
  }
  if (m.meta && !m.pending) body.append(h("div", { class: "meta", dir: "auto" }, m.meta));
  return body;
}

const TOOL_LABELS: Record<string, string> = {
  list_files: "فهرست فایل‌ها",
  read_file: "خواندن فایل",
  search: "جستجو در کد",
  edit_file: "ویرایش فایل",
  write_file: "ساخت فایل",
  run_command: "اجرای فرمان",
  get_diagnostics: "بررسی خطاها",
  spawn_agents: "ایجنت‌های موازی",
};

const TOOL_ICONS: Record<string, string> = {
  list_files: "folder",
  read_file: "file",
  search: "search",
  edit_file: "edit",
  write_file: "filePlus",
  run_command: "terminal",
  get_diagnostics: "alert",
  spawn_agents: "network",
};

/**
 * Sub-agents of this conversation, always visible above the composer: which are running, what each is doing,
 * and how it ended. Hidden when there are none.
 */
function agentsPanel(s: UiState): HTMLElement | undefined {
  // while agents work, a compact strip is useful at a glance; once they are done the «ایجنت‌ها» button holds the detail
  if (!s.agents.some((a) => a.status === "running" || a.status === "awaiting")) return undefined;
  const running = s.agents.filter((a) => a.status === "running" || a.status === "awaiting").length;
  const ok = s.agents.filter((a) => a.status === "ok").length;
  const failed = s.agents.filter((a) => a.status === "error").length;
  const head = h(
    "button",
    { class: "agents-head", title: agentsCollapsed ? "باز کردن" : "جمع کردن" },
    h("span", { class: "agents-caret" }, agentsCollapsed ? "▸" : "▾"),
    icon("network", "ic"),
    h("span", {}, `ایجنت‌های فعال (${fa(s.agents.length)})`),
    h("span", { class: "spacer" }),
    running ? h("span", { class: "agents-count run" }, `${fa(running)} در حال کار`) : undefined,
    ok ? h("span", { class: "agents-count ok" }, `${fa(ok)} موفق`) : undefined,
    failed ? h("span", { class: "agents-count err" }, `${fa(failed)} خطا`) : undefined,
  );
  head.onclick = () => {
    agentsCollapsed = !agentsCollapsed;
    render();
  };
  const panel = h("div", { class: "agents-panel", dir: "rtl" }, head);
  if (!agentsCollapsed) {
    for (const a of s.agents) {
      const iconSym = a.status === "ok" ? "✓" : a.status === "error" ? "✗" : a.status === "awaiting" ? "⏸" : "";
      const meta = a.status === "awaiting" ? "منتظر تأیید" : a.status === "running" ? a.last ?? "در حال کار" : a.status === "ok" ? "پایان یافت" : a.last || "خطا";
      panel.append(
        h(
          "div",
          { class: `agent ${a.status}` },
          h("span", { class: `agent-icon ${a.status}` }, a.status === "running" ? h("span", { class: "mini-spin" }) : iconSym),
          h("span", { class: "agent-title", dir: "auto" }, a.title),
          h("span", { class: "agent-meta", dir: "auto" }, [a.steps ? `${fa(a.steps)} گام` : undefined, meta].filter(Boolean).join(" · ")),
        ),
      );
      if (a.approval && a.approval.kind !== "edit") panel.append(agentApproval(a.approval));
    }
  }
  return panel;
}

/** the agents a spawn_agents step started, with live progress */
function agentsView(agents: UiSubagent[]): HTMLElement {
  const box = h("div", { class: "agents" });
  for (const a of agents) {
    const iconSym = a.status === "ok" ? "✓" : a.status === "error" ? "✗" : a.status === "awaiting" ? "⏸" : "";
    const meta = [a.steps ? `${fa(a.steps)} گام` : undefined, a.status === "awaiting" ? "منتظر تأیید" : a.last].filter(Boolean).join(" · ");
    box.append(
      h(
        "div",
        { class: `agent ${a.status}` },
        h("span", { class: `agent-icon ${a.status}` }, a.status === "running" ? h("span", { class: "mini-spin" }) : iconSym),
        h("span", { class: "agent-title", dir: "auto" }, a.title),
        meta ? h("span", { class: "agent-meta", dir: "auto" }, meta) : undefined,
      ),
    );
    // a command/secret approval must be answerable right here, or the agent waits forever
    if (a.approval && a.approval.kind !== "edit") box.append(agentApproval(a.approval));
  }
  return box;
}

function agentApproval(a: NonNullable<UiSubagent["approval"]>): HTMLElement {
  const label = a.kind === "command" ? "این ایجنت می‌خواهد فرمان زیر را در ریشهٔ پروژه اجرا کند:" : "این ایجنت درخواست دسترسی به فایل حساس زیر را دارد:";
  const btn = (text: string, decision: "accept" | "reject", cls: string) => {
    const b = h("button", { class: cls }, text);
    b.onclick = () => send({ type: "approve", id: a.id, decision });
    return b;
  };
  return h(
    "div",
    { class: "approval agent-approval", dir: "rtl" },
    h("div", { class: "approval-head" }, icon(a.kind === "command" ? "terminal" : "shield", "ic"), h("span", {}, label)),
    h("pre", { class: "approval-detail", dir: "ltr" }, a.detail),
    h("div", { class: "approval-actions" }, btn(a.kind === "command" ? "اجرای فرمان" : "اجازهٔ دسترسی", "accept", "primary small"), btn("رد کردن", "reject", "secondary small")),
  );
}

function stepsView(steps: UiToolStep[]): HTMLElement {
  const box = h("div", { class: "steps" });
  for (const st of steps) {
    const statusBadge =
      st.status === "ok"
        ? h("span", { class: "step-state ok" }, "✓")
        : st.status === "error"
          ? h("span", { class: "step-state error" }, "✗")
          : st.status === "awaiting"
            ? h("span", { class: "step-state awaiting" }, "منتظر تأیید")
            : h("span", { class: "step-state running" }, h("span", { class: "mini-spin" }));
    const det = h("details", { class: `step ${st.status}`, open: openSteps.has(st.id) || st.status === "awaiting" ? true : undefined });
    det.addEventListener("toggle", () => ((det as HTMLDetailsElement).open ? openSteps.add(st.id) : openSteps.delete(st.id)));
    det.append(
      h(
        "summary",
        {},
        h("span", { class: "step-tool-ic" }, icon(TOOL_ICONS[st.name] ?? "code", "ic")),
        h("span", { class: "step-name" }, TOOL_LABELS[st.name] ?? st.name),
        h("span", { class: "step-arg", dir: "ltr" }, st.summary),
        statusBadge,
      ),
    );
    if (st.agents?.length) det.append(agentsView(st.agents));
    if (st.approval) det.append(approvalView(st));
    if (st.preview) det.append(h("pre", { class: "step-out", dir: "ltr" }, st.preview));
    box.append(det);
  }
  return box;
}

function approvalView(st: UiToolStep): HTMLElement {
  const a = st.approval!;
  const btn = (label: string, decision: "accept" | "reject" | "always", cls: string) => {
    const b = h("button", { class: cls }, label);
    b.onclick = () => send({ type: "approve", id: st.id, decision });
    return b;
  };
  const text =
    a.kind === "edit"
      ? "تغییر پیشنهادی در تب تفاوت (Diff) باز شد. آیا اعمال شود؟"
      : a.kind === "command"
        ? "هوشی می‌خواهد فرمان زیر را در ترمینال پروژه اجرا کند:"
        : "هوشی درخواست دسترسی به یک فایل احتمالاً محرمانه را دارد:";
  const icName = a.kind === "edit" ? "edit" : a.kind === "command" ? "terminal" : "shield";
  const box = h("div", { class: "approval", dir: "rtl" }, h("div", { class: "approval-head" }, icon(icName, "ic"), h("span", {}, text)));
  if (a.kind !== "edit") box.append(h("pre", { class: "approval-detail", dir: "ltr" }, a.detail));
  const row = h(
    "div",
    { class: "approval-actions" },
    btn(a.kind === "command" ? "اجرای فرمان" : a.kind === "edit" ? "پذیرفتن تغییر" : "اجازهٔ دسترسی", "accept", "primary small"),
    btn("رد کردن", "reject", "secondary small"),
  );
  if (a.kind === "edit") row.append(btn("پذیرفتن همیشه (ویرایش خودکار)", "always", "link"));
  box.append(row);
  return box;
}

function onMessageClick(e: MouseEvent): void {
  const target = e.target as HTMLElement;
  const a = target.closest("a");
  if (a) {
    e.preventDefault();
    send({ type: "openLink", href: a.getAttribute("href") ?? "" });
    return;
  }
  const btn = target.closest<HTMLButtonElement>("button[data-act]");
  if (!btn) return;
  const block = codeBlocks[Number(btn.dataset.i)];
  if (!block) return;
  const act = btn.dataset.act as "copy" | "insert" | "apply" | "newFile";
  if (act === "copy") {
    send({ type: "copy", code: block.code });
    btn.classList.add("copied");
    const labelSpan = btn.querySelector("span");
    if (labelSpan) labelSpan.textContent = "کپی شد ✓";
    setTimeout(() => {
      btn.classList.remove("copied");
      if (labelSpan) labelSpan.textContent = "کپی";
    }, 1400);
  } else if (act === "insert") send({ type: "insert", code: block.code });
  else send({ type: act, code: block.code, lang: block.lang });
}

/** is the transcript scrolled to the end (so new output may auto-scroll)? */
function nearBottom(): boolean {
  const list = document.getElementById("messages");
  return !list || list.scrollHeight - list.scrollTop - list.clientHeight < 80;
}

// streaming: re-render only the message being streamed, at most once per frame
const dirty = new Set<number>();
let frame = 0;
function scheduleMessage(index: number): void {
  dirty.add(index);
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    const list = document.getElementById("messages");
    if (!list || !state) return;
    const follow = nearBottom();
    for (const i of dirty) {
      const el = list.querySelector<HTMLElement>(`.msg[data-index="${i}"]`);
      const m = state.messages[i];
      if (!el || !m) continue;
      // code block indexes of earlier messages stay valid; rebuild this message's entries
      el.querySelector(".msg-body")?.replaceWith(messageBody(m, i === state.messages.length - 1));
    }
    dirty.clear();
    if (follow) list.scrollTop = list.scrollHeight;
    updateStickyPrompt();
  });
}

// ------------------------------------------------------------------ composer (Claude-style pills + menus)

type MenuKind = "plus" | "slash" | "model" | "mode";
let openMenu: MenuKind | undefined;
let modelFilter = "";

function toggleMenu(kind: MenuKind): void {
  openMenu = openMenu === kind ? undefined : kind;
  modelFilter = "";
  renderMenu();
}

function closeMenu(): void {
  if (!openMenu) return;
  openMenu = undefined;
  renderMenu();
}

document.addEventListener("mousedown", (e) => {
  const t = e.target as HTMLElement;
  if (openMenu && !t.closest(".popover") && !t.closest("[data-menu]")) closeMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openMenu) {
    e.preventDefault();
    closeMenu();
    document.querySelector<HTMLTextAreaElement>("#input")?.focus();
  }
});

const MODE_ICONS: Record<PermissionMode, string> = { manual: "hand", acceptEdits: "code", plan: "plan", auto: "bolt" };
const modeInfo = (m: PermissionMode) => PERMISSION_MODES.find((x) => x.id === m) ?? PERMISSION_MODES[0];

function cycleMode(): void {
  if (!state) return;
  const i = PERMISSION_MODES.findIndex((x) => x.id === state!.permissionMode);
  send({ type: "setPermissionMode", mode: PERMISSION_MODES[(i + 1) % PERMISSION_MODES.length].id });
}

/** The composer's textarea, created once: re-rendering must never throw away the caret or an IME composition. */
let input: HTMLTextAreaElement | undefined;
/** an IME (Persian keyboard, composing a word) is mid-composition: re-rendering now would cancel it */
let composing = false;
let pendingRender = false;
/** the composer should take the caret after the next render (just opened, chat cleared, message sent) */
let focusComposer = true;
/** the agents panel starts open; the user can fold it away */
let agentsCollapsed = false;

function inputElement(): HTMLTextAreaElement {
  if (input) return input;
  const ta = h("textarea", { id: "input", rows: "1", dir: "auto" }) as HTMLTextAreaElement;
  ta.value = vscode.getState()?.draft ?? "";
  ta.addEventListener("compositionstart", () => (composing = true));
  ta.addEventListener("compositionend", () => {
    composing = false;
    if (pendingRender) {
      pendingRender = false;
      render();
    }
  });
  ta.oninput = () => {
    autosize(ta);
    saveDraft();
    renderSlashMenu(ta);
  };
  // Ctrl+V of a screenshot / copied files, and files dropped on the composer, become attachments
  ta.onpaste = (e) => {
    const files = transferFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    void sendFiles(files);
  };
  ta.onkeydown = (e) => {
    if (e.key === "Tab" && e.shiftKey) {
      e.preventDefault();
      cycleMode();
      return;
    }
    const menu = slashMatches(ta.value);
    if (menu.length && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !/\s/.test(ta.value.trim()) && !SLASH_COMMANDS.some((c) => `/${c.name}` === ta.value.trim())))) {
      e.preventDefault();
      ta.value = `/${menu[0].name} `;
      autosize(ta);
      renderSlashMenu(ta);
      return;
    }
    if (e.key === "Escape" && menu.length) {
      ta.value = "";
      renderSlashMenu(ta);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  setTimeout(() => autosize(ta));
  return (input = ta);
}

/** Built once. Only its labels change afterwards — never its nodes, or the caret would leave the textarea. */
interface Composer {
  wrap: HTMLElement;
  box: HTMLElement;
  modelDot: HTMLElement;
  modelName: HTMLElement;
  modelSub: HTMLElement;
  modePill: HTMLElement;
  agentsPill: HTMLElement;
  agentsPillCount: HTMLElement;
  modeLabel: HTMLElement;
  action: HTMLButtonElement;
  chipBox: HTMLElement;
  slashBox: HTMLElement;
  menuBox: HTMLElement;
}
let composerUi: Composer | undefined;

function providerColorClass(provider?: string): string {
  const p = (provider ?? "").toLowerCase();
  if (p.includes("anthropic")) return "prov-anthropic";
  if (p.includes("openai")) return "prov-openai";
  if (p.includes("gemini") || p.includes("google")) return "prov-gemini";
  if (p.includes("xai") || p.includes("grok")) return "prov-xai";
  return "prov-default";
}

function buildComposer(): HTMLElement {
  const ta = inputElement();
  const plus = h("button", { class: "icon pill-icon", title: "پیوست فایل یا تصویر", "data-menu": "plus" });
  plus.append(icon("plus"));
  plus.onclick = () => toggleMenu("plus");
  const slash = h("button", { class: "icon pill-icon boxed", title: "دستورات سریع (/)", "data-menu": "slash" });
  slash.append(icon("slash"));
  slash.onclick = () => toggleMenu("slash");

  const modelDot = h("span", { class: "prov-dot" });
  const modelName = h("span", { class: "pill-name" });
  const modelSub = h("span", { class: "pill-sub" });
  const modelPill = h("button", { class: "pill model-pill", title: "انتخاب مدل هوش مصنوعی", "data-menu": "model", dir: "ltr" }, modelDot, modelName, modelSub);
  modelPill.onclick = () => toggleMenu("model");

  const modeLabel = h("span", {});
  const modeIcon = h("span", { class: "mode-ic" });
  const modePill = h("button", { class: "pill mode-pill", "data-menu": "mode" }, modeIcon, modeLabel);
  modePill.onclick = () => toggleMenu("mode");

  const agentsPillCount = h("span", { class: "agents-pill-count", hidden: true });
  const agentsPill = h("button", { class: "pill agents-pill", title: "ایجنت‌ها: وضعیت و جزئیات ایجنت‌های این گفتگو", "data-menu": "agents" });
  agentsPill.append(h("span", { class: "agents-pill-dot" }), h("span", {}, "ایجنت‌ها"), agentsPillCount);
  agentsPill.onclick = () => {
    showAgents = !showAgents;
    showHistory = false;
    showUsage = false;
    render();
  };

  const action = h("button", { class: "send" }) as HTMLButtonElement;
  action.onclick = () => (state?.busy ? send({ type: "stop" }) : submit());

  const bar = h("div", { class: "composer-bar", dir: "rtl" }, plus, slash, modelPill, h("span", { class: "spacer" }), agentsPill, modePill, action);
  const chipBox = h("div", { class: "chips", id: "chips" });
  const slashBox = h("div", { class: "slash-menu", id: "slash" });
  const menuBox = h("div", { id: "menu" });
  const box = h("div", { class: "composer-box" }, chipBox, ta, bar);
  box.ondragover = (e) => {
    const types = e.dataTransfer?.types ?? [];
    if (types.includes("Files") || types.includes("text/uri-list") || types.includes("ResourceURLs")) {
      e.preventDefault();
      box.classList.add("drag-over");
    }
  };
  box.ondragleave = () => box.classList.remove("drag-over");
  box.ondrop = (e) => {
    box.classList.remove("drag-over");
    const files = transferFiles(e.dataTransfer);
    if (files.length) {
      e.preventDefault();
      void sendFiles(files);
      return;
    }
    const uris = transferUris(e.dataTransfer);
    if (uris.length) {
      e.preventDefault();
      send({ type: "attachUris", uris });
    }
  };
  const wrap = h("div", { class: "composer" }, slashBox, menuBox, box);
  composerUi = { wrap, box, modelDot, modelName, modelSub, modePill, agentsPill, agentsPillCount, modeLabel, action, chipBox, slashBox, menuBox };
  return wrap;
}

/** Refresh what the composer shows without replacing a single node. */
function updateComposer(s: UiState): void {
  const c = composerUi;
  if (!c) return;
  const ta = inputElement();
  ta.placeholder = s.busy ? "در حال کار… (پیام بعدی در صف می‌ماند و خودکار ارسال می‌شود)" : "از هوشی بپرسید یا بگویید چه کاری انجام دهد…  (/ دستورات · @ فایل)";
  c.box.classList.toggle("is-busy", s.busy);

  const current = s.models.find((m) => m.id === s.model);
  c.modelDot.className = `prov-dot ${providerColorClass(current?.provider ?? s.model)}`;
  c.modelName.textContent = current?.name ?? s.model.split("/").pop() ?? s.model;
  c.modelSub.textContent = s.showEffort && s.effort !== "auto" ? effortLabel(s.effort) : "";

  const mode = modeInfo(s.permissionMode);
  c.modePill.className = `pill mode-pill${s.agent.enabled ? "" : " off"} mode-${s.permissionMode}`;
  c.modePill.title = s.agent.enabled ? `${mode.label}: ${mode.description} (Shift+Tab برای تغییر)` : s.agent.reason ?? "";
  c.modeLabel.textContent = s.agent.enabled ? mode.label : "فقط چت";
  const iconName = s.agent.enabled ? MODE_ICONS[s.permissionMode] : "chat";
  const holder = c.modePill.firstElementChild as HTMLElement;
  if (holder.dataset.icon !== iconName) {
    holder.dataset.icon = iconName;
    holder.replaceChildren(icon(iconName));
  } else if (!holder.firstElementChild) {
    holder.replaceChildren(icon(iconName));
  }

  const running = s.agents.filter((a) => a.status === "running" || a.status === "awaiting").length;
  c.agentsPill.hidden = !s.agents.length;
  c.agentsPill.classList.toggle("on", showAgents);
  c.agentsPill.classList.toggle("busy", running > 0);
  c.agentsPillCount.hidden = !running;
  c.agentsPillCount.textContent = running ? fa(running) : "";
  c.agentsPill.title = s.agents.length
    ? `ایجنت‌ها (${fa(s.agents.length)}${running ? `، ${fa(running)} در حال کار` : ""})`
    : "ایجنت‌ها";

  c.action.className = `send${s.busy ? " stop" : ""}`;
  c.action.title = s.busy ? "توقف اجرا" : "ارسال پیام (Enter)";
  const want = s.busy ? "stop" : "up";
  if (c.action.dataset.icon !== want) {
    c.action.dataset.icon = want;
    c.action.replaceChildren(icon(want));
  }
  setTimeout(renderMenu);
}

function agentReason(s: UiState): HTMLElement {
  const row = h("div", { class: "agent-reason", dir: "rtl" }, icon("alert", "ic"), h("span", {}, s.agent.reason!));
  if (s.agent.fix) {
    const label = { openFolder: "باز کردن پوشهٔ پروژه", enableAgent: "روشن کردن حالت عامل", pickModel: "تغییر مدل" }[s.agent.fix];
    const fix = h("button", { class: "link-btn" }, label);
    fix.onclick = () => (s.agent.fix === "pickModel" ? toggleMenu("model") : send({ type: "agentFix", fix: s.agent.fix! }));
    row.append(fix);
  }
  return row;
}

function renderMenu(): void {
  const slot = document.getElementById("menu");
  if (!slot || !state) return;
  document.querySelectorAll("[data-menu]").forEach((b) => b.classList.toggle("open", (b as HTMLElement).dataset.menu === openMenu));
  if (!openMenu) {
    slot.replaceChildren();
    return;
  }
  const s = state;
  const pop = h("div", { class: `popover pop-${openMenu}`, dir: "rtl", role: "menu" });
  if (openMenu === "plus") pop.append(...plusMenu());
  else if (openMenu === "slash") pop.append(...slashMenu());
  else if (openMenu === "model") pop.append(...modelMenu(s));
  else pop.append(...modeMenu(s));
  slot.replaceChildren(pop);
  pop.querySelector<HTMLInputElement>("input.menu-filter")?.focus();
  pop.querySelector<HTMLElement>(".menu-item.selected")?.scrollIntoView({ block: "nearest" });
}

function menuItem(opts: { icon?: string; dotClass?: string; label: string; desc?: string; badges?: string[]; selected?: boolean; disabled?: boolean; ltr?: boolean; onClick: () => void }): HTMLElement {
  const b = h("button", { class: `menu-item${opts.selected ? " selected" : ""}`, disabled: opts.disabled, role: "menuitem" });
  if (opts.icon) b.append(icon(opts.icon, "ic menu-ic"));
  else if (opts.dotClass) b.append(h("span", { class: `prov-dot ${opts.dotClass}` }));

  const labelRow = h("span", { class: "menu-label-row" }, h("span", { class: "menu-label", dir: opts.ltr ? "ltr" : "auto" }, opts.label));
  if (opts.badges?.length) {
    const badgeWrap = h("span", { class: "menu-caps" }, ...opts.badges.map((t) => h("span", { class: "cap-tag" }, t)));
    labelRow.append(badgeWrap);
  }
  b.append(h("span", { class: "menu-text" }, labelRow, opts.desc ? h("span", { class: "menu-desc", dir: "auto" }, opts.desc) : undefined));
  if (opts.selected) b.append(icon("check", "ic menu-check"));
  b.onclick = () => {
    if (opts.disabled) return;
    opts.onClick();
  };
  return b;
}

function plusMenu(): HTMLElement[] {
  return [
    h("div", { class: "menu-head" }, icon("plus", "ic"), h("span", {}, "افزودن زمینه به گفتگو")),
    menuItem({ icon: "upload", label: "پیوست فایل یا تصویر", desc: "انتخاب از رایانه (یا Ctrl+V در کادر پیام)", onClick: () => (closeMenu(), send({ type: "attachFromDisk" })) }),
    menuItem({ icon: "file", label: "انتخاب فایل از پروژه", desc: "جستجو در فایل‌های فضای کاری (@)", onClick: () => (closeMenu(), send({ type: "attachFile" })) }),
  ];
}

function slashMenu(): HTMLElement[] {
  return [
    h("div", { class: "menu-head" }, icon("slash", "ic"), h("span", {}, "دستورات سریع")),
    ...SLASH_COMMANDS.map((c) =>
      menuItem({
        label: `/${c.name}`,
        desc: c.description,
        ltr: true,
        onClick: () => {
          closeMenu();
          runSlash(c.name, "");
        },
      }),
    ),
  ];
}

function effortRow(s: UiState): HTMLElement {
  const row = h(
    "div",
    { class: "effort-row", title: "میزان فکر کردن مدل‌های استدلالی (reasoning effort)" },
    icon("brain", "ic menu-ic"),
    h("span", { class: "menu-label" }, "عمق تفکر"),
    h("span", { class: "spacer" }),
  );
  const seg = h("div", { class: "effort-seg", role: "radiogroup" });
  for (const [v, label] of EFFORT_OPTIONS) {
    const btn = h("button", { class: `effort-btn${v === s.effort ? " on" : ""}`, title: label, role: "radio", "aria-checked": v === s.effort ? "true" : "false" }, label);
    btn.onclick = () => send({ type: "setEffort", effort: v });
    seg.append(btn);
  }
  return h("div", { class: "effort-block" }, row, seg);
}

function modelMenu(s: UiState): HTMLElement[] {
  const out: HTMLElement[] = [h("div", { class: "menu-head" }, icon("sparkle", "ic"), h("span", {}, "انتخاب مدل هوش مصنوعی"))];
  if (s.models.length > 6) {
    const f = h("input", { class: "menu-filter", placeholder: "جستجوی نام مدل یا شرکت…", dir: "auto", value: modelFilter }) as HTMLInputElement;
    f.oninput = () => {
      modelFilter = f.value;
      const list = document.querySelector(".popover .menu-list");
      list?.replaceChildren(...modelItems(s));
    };
    f.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        (document.querySelector(".popover .menu-list .menu-item:not([disabled])") as HTMLButtonElement | null)?.click();
      }
    };
    out.push(f);
  }
  out.push(h("div", { class: "menu-list" }, ...modelItems(s)));
  if (s.showEffort) out.push(h("div", { class: "menu-sep" }), effortRow(s));
  return out;
}

function modelItems(s: UiState): HTMLElement[] {
  const q = modelFilter.trim().toLowerCase();
  const items: HTMLElement[] = [];
  let group = "";
  for (const m of s.models) {
    if (q && !`${m.name} ${m.id} ${m.providerName}`.toLowerCase().includes(q)) continue;
    if (m.providerName !== group) {
      group = m.providerName;
      items.push(h("div", { class: "menu-group" }, h("span", { class: `prov-dot ${providerColorClass(m.provider)}` }), group));
    }
    const badges: string[] = [];
    if (m.contextWindow) badges.push(m.contextWindow >= 1_000_000 ? `${fa(m.contextWindow / 1_000_000, 1)}M` : `${fa(Math.round(m.contextWindow / 1000))}K`);
    if (m.tools) badges.push("عامل");
    if (m.reasoning) badges.push("تفکر");

    const desc = m.allowed ? m.hint : "در پلن فعلی در دسترس نیست";
    items.push(
      menuItem({
        icon: m.allowed ? undefined : "lock",
        dotClass: m.allowed ? providerColorClass(m.provider) : undefined,
        label: m.name,
        desc,
        badges,
        ltr: true,
        selected: m.id === s.model,
        disabled: !m.allowed,
        onClick: () => {
          closeMenu();
          send({ type: "setModel", id: m.id });
        },
      }),
    );
  }
  if (!items.length) items.push(h("p", { class: "hint" }, s.models.length ? "مدلی پیدا نشد." : "فهرست مدل‌ها هنوز دریافت نشده است."));
  return items;
}

function modeMenu(s: UiState): HTMLElement[] {
  const out: HTMLElement[] = [
    h(
      "div",
      { class: "menu-head" },
      icon("bolt", "ic"),
      h("span", {}, "حالت کار عامل"),
      h("span", { class: "spacer" }),
      h("span", { class: "kbd-hint", dir: "ltr" }, h("kbd", {}, "⇧"), "+", h("kbd", {}, "Tab")),
    ),
  ];
  if (!s.agent.enabled && s.agent.reason) out.push(agentReason(s));
  else if (!s.agent.trusted) out.push(h("div", { class: "agent-reason" }, "این فضای کاری غیرمطمئن (Restricted Mode) است؛ هوشی فقط می‌خواند و جستجو می‌کند."));
  for (const m of PERMISSION_MODES) {
    out.push(
      menuItem({
        icon: MODE_ICONS[m.id],
        label: m.label,
        desc: m.description,
        selected: m.id === s.permissionMode,
        onClick: () => {
          closeMenu();
          send({ type: "setPermissionMode", mode: m.id });
        },
      }),
    );
  }
  if (s.showEffort) out.push(h("div", { class: "menu-sep" }), effortRow(s));
  return out;
}

function slashMatches(value: string): typeof SLASH_COMMANDS {
  const m = value.match(/^\/(\S*)$/);
  if (!m) return [];
  return SLASH_COMMANDS.filter((c) => c.name.toLowerCase().startsWith(m[1].toLowerCase()));
}

function renderSlashMenu(ta: HTMLTextAreaElement): void {
  const box = document.getElementById("slash");
  if (!box) return;
  const items = slashMatches(ta.value).map((c) => {
    const b = h(
      "button",
      { class: "slash-item", dir: "ltr" },
      h("span", { class: "slash-name" }, `/${c.name}`),
      c.args ? h("span", { class: "slash-args" }, ` ${c.args}`) : undefined,
      h("span", { class: "slash-desc", dir: "rtl" }, c.description),
    );
    b.onmousedown = (e) => {
      e.preventDefault();
      ta.value = `/${c.name} `;
      ta.focus();
      renderSlashMenu(ta);
    };
    return b;
  });
  box.replaceChildren(...items);
  box.style.display = items.length ? "" : "none";
}

/** Plan mode: once the plan is written, offer to carry it out. */
function planActions(s: UiState): HTMLElement | undefined {
  const last = s.messages.at(-1);
  if (s.permissionMode !== "plan" || s.busy || !s.agent.enabled || !last || last.role !== "assistant" || last.pending || last.error || !last.content.trim()) return undefined;
  const run = h("button", { class: "primary small" }, "اجرای طرح (ویرایش خودکار)");
  run.onclick = () => send({ type: "executePlan", mode: "acceptEdits" });
  const manual = h("button", { class: "secondary small" }, "اجرا با تأیید هر ویرایش");
  manual.onclick = () => send({ type: "executePlan", mode: "manual" });
  return h("div", { class: "plan-actions", dir: "rtl" }, icon("plan", "ic"), h("span", {}, "طرح آمادهٔ اجراست"), h("span", { class: "spacer" }), manual, run);
}

function renderChips(): void {
  const box = document.getElementById("chips");
  if (!box || !state) return;
  const s = state;
  const items: HTMLElement[] = [];
  if (s.editorLabel) {
    const chip = h(
      "button",
      { class: `chip${s.includeEditor ? " on" : ""}`, dir: "ltr", title: s.includeEditor ? "فایل باز پیوست می‌شود — کلیک برای غیرفعال کردن" : "پیوست نمی‌شود — کلیک برای فعال کردن" },
      icon("code", "ic chip-ic"),
      h("span", {}, s.editorLabel),
    );
    chip.onclick = () => send({ type: "toggleEditor" });
    items.push(chip);
  }
  const KIND_BADGE: Record<string, string> = { pdf: "PDF", docx: "DOCX", xlsx: "XLSX", pptx: "PPTX", image: "IMG" };
  s.attachments.forEach((a, i) => {
    const badge = a.kind && KIND_BADGE[a.kind] ? h("span", { class: `chip-badge chip-badge-${a.kind}` }, KIND_BADGE[a.kind]) : undefined;
    const chip = h("span", { class: "chip on", dir: "ltr", title: a.path }, icon("file", "ic chip-ic"), badge, h("span", {}, a.label));
    const x = h("button", { class: "chip-x", title: "حذف پیوست" }, "✕");
    x.onclick = () => send({ type: "removeAttachment", index: i });
    chip.append(x);
    items.push(chip);
  });
  box.replaceChildren(...items);
  box.style.display = items.length ? "" : "none";
}

/** context meter, compact, session cost and account */
function footer(s: UiState): HTMLElement {
  const pct = Math.min(100, Math.round((s.context.used / Math.max(1, s.context.window)) * 100));
  const meter = h(
    "span",
    {
      class: `meter ${s.context.level}`,
      title: `زمینهٔ ارسالی ≈ ${fa(s.context.used)} از ${fa(s.context.window)} توکنِ قابل‌استفاده${s.context.level !== "ok" ? " — نزدیک به سقف؛ خودکار فشرده می‌شود یا فشرده‌سازی را بزنید" : ""}`,
    },
    h("span", { class: "meter-bar" }, h("span", { class: "meter-fill", style: `width:${pct}%` })),
    h("span", { class: "meter-pct" }, `${fa(pct)}٪`),
  );
  const compact = h(
    "button",
    { class: "link compact-btn", title: "خلاصه کردن تاریخچه برای آزاد کردن زمینه (/compact)", disabled: s.busy || s.compacting || s.messages.length < 5 },
    "فشرده‌سازی",
  );
  compact.onclick = () => send({ type: "compact" });
  const acc = h(
    "button",
    { class: `footer-acc${s.lowBalance ? " warn" : ""}`, title: `${s.accountDetail ?? ""}\nکلیک: ${s.mode === "apikey" ? "شارژ کیف پول API" : "مدیریت اشتراک"}` },
    s.account ? `${s.lowBalance ? "⚠️ " : ""}${s.account}` : "",
  );
  acc.onclick = () => send({ type: "openBilling" });
  return h(
    "div",
    { class: "footer", dir: "rtl" },
    h("span", { class: "footer-user" }, icon(s.mode === "apikey" ? "key" : "user", "ic foot-ic"), h("span", {}, s.mode === "apikey" ? "کلید API" : (s.userName ?? "حساب هوشی"))),
    meter,
    compact,
    h("span", { class: "spacer" }),
    s.session ? h("span", { class: "session" }, s.session) : undefined,
    s.account ? acc : undefined,
  );
}

function runSlash(name: string, arg: string): void {
  if (name === "model" && !arg) return toggleMenu("model");
  if ((name === "mode" || name === "effort") && !arg) return toggleMenu("mode");
  if (name === "usage") {
    showUsage = true;
    showHistory = false;
    showAgents = false;
    usage = { ...usage, loading: true };
    render();
  }
  send({ type: "slash", name, arg });
}

function submit(): void {
  const ta = document.querySelector<HTMLTextAreaElement>("#input");
  if (!ta || !state || state.busy) return;
  const text = ta.value.trim();
  if (!text && !state.attachments.length) return;
  ta.value = "";
  saveDraft();
  autosize(ta);
  renderSlashMenu(ta);
  focusComposer = true;
  if (text) {
    const slash = text.match(/^\/([a-z]+)(?:\s+([\s\S]*))?$/i);
    const cmd = slash && SLASH_COMMANDS.find((c) => c.name.toLowerCase() === slash[1].toLowerCase());
    if (cmd) return runSlash(cmd.name, (slash![2] ?? "").trim());
  }
  send({ type: "send", text });
}

function autosize(ta: HTMLTextAreaElement): void {
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight, 220)}px`;
}

function saveDraft(): void {
  vscode.setState({ draft: document.querySelector<HTMLTextAreaElement>("#input")?.value ?? "" });
}

send({ type: "ready" });
