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
import { PERMISSION_MODES, SLASH_COMMANDS } from "../src/protocol";
import type { Effort, FromWebview, PermissionMode, ToWebview, UiMessage, UiState, UiSubagent, UiToolStep, UiUsage } from "../src/protocol";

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
      return `<div class="code" dir="ltr"><div class="code-bar"><span class="code-lang">${esc(language || "code")}</span><span class="code-actions">
<button data-act="copy" data-i="${i}" title="کپی">کپی</button><button data-act="insert" data-i="${i}" title="درج در محل نشانگر">درج</button><button data-act="apply" data-i="${i}" title="نمایش تفاوت و اعمال در فایل">اعمال</button><button data-act="newFile" data-i="${i}" title="باز کردن در فایل جدید">فایل جدید</button>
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

const MAX_PASTE_BYTES = 10 * 1024 * 1024;

async function sendFiles(files: File[]): Promise<void> {
  const out: { name: string; mime: string; data: string }[] = [];
  for (const [i, f] of files.entries()) {
    if (f.size > MAX_PASTE_BYTES) continue;
    const data = await new Promise<string>((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
      r.onerror = () => resolve("");
      r.readAsDataURL(f);
    });
    const ext = (f.type.split("/")[1] ?? "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "");
    if (data) out.push({ name: f.name || `screenshot-${Date.now()}-${i}.${ext}`, mime: f.type, data });
  }
  if (out.length) send({ type: "pasteFiles", files: out });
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
      render();
      break;
    case "showUsage":
      showUsage = true;
      showHistory = false;
      usage = { ...usage, loading: true };
      render();
      break;
    case "usage":
      usage = { data: m.data, error: m.error };
      if (showUsage) render();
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
    app.replaceChildren(signInScreen());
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
  const bar = topBar();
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
  const root = h("div", { class: "chat" }, topbar, tasks, body, plan, agents, buildComposer(), footerSlot, reason);
  return { root, topbar, tasks, body, plan, agents, footer: footerSlot, reason };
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

/** The cat logo; its URL comes from the host page (webview resource URIs differ per session). */
function logoMark(size = ""): HTMLElement | undefined {
  const src = document.body.dataset.logo;
  return src ? h("img", { class: `logo-mark ${size}`.trim(), src, alt: "", "aria-hidden": "true", width: "88", height: "88" }) : undefined;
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
    // floating glass tiles: code, bolt, chat, gauge
    tile("t1", "m16 18 6-6-6-6M8 6l-6 6 6 6"),
    tile("t2", "M13 2 3 14h9l-1 8 10-12h-9l1-8z"),
    tile("t3", "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"),
    tile("t4", "M12 14l4-4M3.3 19a10 10 0 1 1 17.4 0"),
  );
}

function signInScreen(): HTMLElement {
  const btn1 = h("button", { class: "primary" }, "ورود با حساب هوشی");
  btn1.onclick = () => send({ type: "signIn" });
  const btn2 = h("button", { class: "secondary" }, "استفاده با کلید API");
  btn2.onclick = () => send({ type: "useApiKey" });
  return h(
    "div",
    { class: "welcome hero-wrap", dir: "rtl" },
    heroStage("lg"),
    logoMark(),
    h("div", { class: "logo" }, "هوشی"),
    h("p", {}, "دستیار کدنویسی هوشی: Claude، GPT و Gemini داخل VS Code."),
    btn1,
    h("p", { class: "hint" }, "با اشتراک هوشی: مصرف از همان سقف ۵ ساعته و هفتگی پلن شما (حداکثر ۳ دستگاه). در مرورگر وارد می‌شوید و اتصال را تأیید می‌کنید."),
    btn2,
    h("p", { class: "hint" }, "با کلید API (hk-…): پرداخت به‌ازای مصرف با قیمت API از کیف پول API، بدون محدودیت پلن."),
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
  up: "M12 19V5M5 12l7-7 7 7",
  stop: "M7 7h10v10H7z",
  lock: "M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4",
  gauge: "M12 14l4-4M3.3 19a10 10 0 1 1 17.4 0",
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
  return h("div", { class: "tasks", dir: "rtl" }, h("div", { class: "tasks-head" }, h("span", {}, `🤖 ${fa(s.tasks.length)} ایجنت در حال کار`)), ...rows);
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
  const close = h("button", { class: "link" }, "بازگشت به گفتگو");
  close.onclick = () => {
    showAgents = false;
    render();
  };
  if (!s.agents.length) {
    box.append(h("div", { class: "section-title row" }, h("span", {}, "ایجنت‌ها"), h("span", { class: "spacer" }), close));
    box.append(h("p", { class: "hint" }, "در این گفتگو هنوز ایجنتی ساخته نشده. هوشی وقتی کار به چند بخش مستقل تقسیم شود، خودش چند ایجنت موازی می‌سازد."));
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
  box.append(
    h("div", { class: "section-title row" },
      h("span", {}, "ایجنت‌های این گفتگو"),
      h("span", { class: "spacer" }),
      running ? h("span", { class: "agents-count run" }, `${fa(running)} در حال کار`) : undefined,
      h("span", { class: "agents-count ok" }, `${fa(done)} موفق`),
      failed ? h("span", { class: "agents-count err" }, `${fa(failed)} خطا`) : undefined,
      close,
    ),
  );
  for (const agents of groups.values()) {
    const okCount = agents.filter((a) => a.status === "ok").length;
    const card = h("div", { class: "agents-group" },
      h("div", { class: "agents-group-head" },
        h("span", { class: "agents-group-title" }, `اجرای موازی · ${fa(agents.length)} ایجنت`),
        h("span", { class: "spacer" }),
        h("span", { class: "agents-count" }, `${fa(okCount)}/${fa(agents.length)} موفق`),
      ),
    );
    for (const a of agents) {
      const icon = a.status === "ok" ? "✓" : a.status === "error" ? "✗" : a.status === "awaiting" ? "⏸" : "⋯";
      const elapsed = a.startedAt ? (a.endedAt ?? Date.now()) - a.startedAt : 0;
      const head = h("details", { class: `agent-card ${a.status}`, open: a.status === "running" || a.status === "awaiting" ? true : undefined },
        h("summary", {},
          h("span", { class: `agent-icon ${a.status}` }, icon),
          h("span", { class: "agent-title", dir: "auto" }, a.title),
          h("span", { class: "spacer" }),
          a.files?.length ? h("span", { class: "agent-badge" }, `${fa(a.files.length)} فایل`) : undefined,
          h("span", { class: "agent-badge" }, `${fa(a.steps)} فراخوانی`),
          elapsed ? h("span", { class: "agent-badge muted" }, faDur(elapsed)) : undefined,
        ),
      );
      if (a.task) head.append(h("div", { class: "agent-task" }, h("span", { class: "agent-label" }, "وظیفه"), h("div", { class: "agent-task-text", dir: "auto" }, a.task)));
      if (a.status === "running" && a.last) head.append(h("div", { class: "agent-now" }, h("span", { class: "agent-label" }, "الان"), h("div", { dir: "auto" }, a.last)));
      if (a.approval && a.approval.kind !== "edit") head.append(agentApproval(a.approval));
      if (a.files?.length) {
        head.append(h("div", { class: "agent-block" }, h("div", { class: "agent-label" }, "فایل‌های تغییرکرده"),
          h("div", { class: "agent-files" }, ...a.files.map((f) => h("span", { class: "chip static", dir: "ltr" }, f)))));
      }
      if (a.report) head.append(h("div", { class: "agent-block" }, h("div", { class: "agent-label" }, a.status === "ok" ? "گزارش" : "نتیجه"),
        a.report.length > 40
          ? h("details", { class: "agent-report" }, h("summary", {}, "نمایش متن"), h("div", { class: "markdown", dir: "auto", html: false }, a.report))
          : h("div", { class: "agent-report-text", dir: "auto" }, a.report)));
      if (a.model) head.append(h("div", { class: "agent-foot" }, h("span", { class: "hint inline" }, `مدل: ${a.model}`)));
      card.append(head);
    }
    box.append(card);
  }
  return box;
}

function topBar(): HTMLElement {
  const bar = h("div", { class: "topbar", dir: "rtl" }, h("span", { class: "spacer" }));
  bar.append(
    iconButton(
      "chart",
      "مصرف و سقف پلن / کیف پول API",
      () => {
        showUsage = !showUsage;
        showHistory = false;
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
      "گفتگوهای قبلی",
      () => {
        showHistory = !showHistory;
        showUsage = false;
        render();
      },
      showHistory,
    ),
  );
  if (document.body.classList.contains("view")) bar.append(iconButton("external", "باز کردن در تب ویرایشگر", () => send({ type: "openInEditor" })));
  bar.append(
    iconButton("newchat", "گفتگوی جدید", () => {
      showHistory = false;
      showUsage = false;
      send({ type: "newChat" });
    }),
  );
  return bar;
}

function historyPanel(s: UiState): HTMLElement {
  const items = s.history.map((c) => {
    const del = h("button", { class: "icon small", title: "حذف" }, "✕");
    del.onclick = (e) => {
      e.stopPropagation();
      send({ type: "deleteConversation", id: c.id });
    };
    const row = h("div", { class: `history-item${c.id === s.conversationId ? " active" : ""}`, dir: "auto" }, h("span", { class: "title" }, c.title), h("span", { class: "date" }, new Date(c.updatedAt).toLocaleDateString("fa-IR")), del);
    row.onclick = () => {
      showHistory = false;
      send({ type: "loadConversation", id: c.id });
    };
    return row;
  });
  return h("div", { class: "history", id: "messages" }, h("div", { class: "section-title" }, "گفتگوهای این پروژه"), ...(items.length ? items : [h("p", { class: "hint" }, "هنوز گفتگویی ندارید.")]));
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

function usagePanel(): HTMLElement {
  const box = h("div", { class: "usage", id: "messages", dir: "rtl" });
  const close = h("button", { class: "link" }, "بازگشت به گفتگو");
  close.onclick = () => {
    showUsage = false;
    render();
  };
  const refresh = h("button", { class: "link" }, "به‌روزرسانی");
  refresh.onclick = () => {
    usage = { ...usage, loading: true };
    send({ type: "loadUsage" });
    render();
  };
  box.append(h("div", { class: "section-title row" }, h("span", {}, state?.mode === "apikey" ? "مصرف و کیف پول API" : "مصرف و سقف پلن"), h("span", { class: "spacer" }), refresh, close));
  if (usage.loading && !usage.data) {
    box.append(h("p", { class: "hint" }, "در حال دریافت…"));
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
    const up = h("button", { class: "link" }, "ارتقای پلن");
    up.onclick = () => send({ type: "openBilling" });
    const win = (label: string, w: { usedPercent: number; resetsAt?: string }) => {
      const until = w.usedPercent > 0 && w.resetsAt ? untilText(w.resetsAt) : undefined;
      return h("div", { class: "window" },
        h("div", { class: "row" }, h("span", {}, label), h("span", { class: "spacer" }), h("strong", {}, `${fa(w.usedPercent, 1)}٪`)),
        h("div", { class: "bar", title: `${fa(w.usedPercent, 1)}٪ مصرف‌شده` }, h("div", { class: `bar-fill${w.usedPercent >= 90 ? " low" : ""}`, style: `width:${w.usedPercent.toFixed(1)}%` })),
        until ? h("div", { class: "hint inline" }, `آزاد شدن ظرفیت: ${until} دیگر`) : undefined,
      );
    };
    box.append(
      h("div", { class: "card" },
        h("div", { class: "row" }, h("strong", {}, `پلن ${u.plan ?? "—"}`), h("span", { class: "spacer" }), up),
        win("سقف ۵ ساعته", u.windows.fiveHour),
        win("سقف هفتگی", u.windows.week),
        u.low ? h("div", { class: "hint inline warn" }, "⚠️ سقف مصرف پلن نزدیک به پر شدن است.") : undefined,
        h("div", { class: "hint inline" }, "مصرف افزونه و وب‌اپ هوشی از همین سقف‌ها کم می‌شود."),
      ),
    );
  }
  if (u.balance != null) {
    const charge = h("button", { class: "link" }, "شارژ کیف پول API");
    charge.onclick = () => send({ type: "openBilling" });
    box.append(
      h("div", { class: "card" },
        h("div", { class: "row" }, h("strong", {}, `موجودی کیف پول API: ${fa(u.balance)} تومان`), h("span", { class: "spacer" }), charge),
        u.low ? h("div", { class: "hint inline warn" }, "⚠️ موجودی کیف پول API کم است؛ برای ادامهٔ استفاده آن را شارژ کنید.") : undefined,
        h("div", { class: "hint inline" }, "هزینهٔ هر درخواست با قیمت API به تومان از کیف پول API کم می‌شود."),
      ),
    );
  }
  box.append(
    h("div", { class: "stats" },
      stat("درخواست", fa(u.totals.requests)),
      stat("توکن ورودی", fa(u.totals.inputTokens)),
      stat("توکن خروجی", fa(u.totals.outputTokens)),
      sub ? undefined : stat(`هزینه (${unit})`, fa(u.totals.amount)),
    ),
  );
  box.append(h("div", { class: "section-title" }, `${fa(u.days)} روز گذشته`), dailyChart(u));
  if (u.byModel.length) {
    const table = h("table", { class: "models-table" }, h("thead", {}, h("tr", {}, h("th", {}, "مدل"), h("th", {}, "درخواست"), h("th", {}, "توکن ورودی/خروجی"), h("th", {}, unit))));
    const body = h("tbody");
    for (const m of u.byModel) body.append(h("tr", {}, h("td", { dir: "ltr", class: "model" }, m.model.split("/").pop() ?? m.model), h("td", {}, fa(m.requests)), h("td", {}, `${fa(m.inputTokens)} / ${fa(m.outputTokens)}`), h("td", {}, fa(m.amount))));
    table.append(body);
    box.append(h("div", { class: "section-title" }, "به تفکیک مدل"), table);
  } else {
    box.append(h("p", { class: "hint" }, "در این بازه مصرفی ثبت نشده است."));
  }
  if (state?.session) box.append(h("p", { class: "hint" }, state.session));
  return box;
}

function stat(label: string, value: string): HTMLElement {
  return h("div", { class: "stat" }, h("div", { class: "stat-value" }, value), h("div", { class: "stat-label" }, label));
}

/** Plain SVG bar chart: one bar per day. */
function dailyChart(u: UiUsage): HTMLElement {
  const NS = "http://www.w3.org/2000/svg";
  const W = 280, H = 90, pad = 2;
  const max = Math.max(1, ...u.daily.map((d) => d.amount));
  const bw = W / Math.max(1, u.daily.length);
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H + 14}`);
  svg.setAttribute("class", "chart");
  svg.setAttribute("role", "img");
  svg.setAttribute("dir", "ltr");
  u.daily.forEach((d, i) => {
    const bh = d.amount > 0 ? Math.max(2, (d.amount / max) * H) : 0;
    const r = document.createElementNS(NS, "rect");
    r.setAttribute("x", String(i * bw + pad));
    r.setAttribute("y", String(H - bh));
    r.setAttribute("width", String(Math.max(1, bw - pad * 2)));
    r.setAttribute("height", String(bh));
    r.setAttribute("rx", "1.5");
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
    label.setAttribute("y", String(H + 12));
    label.setAttribute("text-anchor", anchor);
    label.setAttribute("class", "chart-label");
    label.textContent = new Date(d.date + "T00:00:00Z").toLocaleDateString("fa-IR", { month: "short", day: "numeric" });
    svg.append(label);
  }
  const wrap = h("div", { class: "chart-wrap" });
  wrap.append(svg);
  wrap.append(h("div", { class: "hint inline" }, `بیشترین مصرف روزانه: ${fa(max)} ${u.unit}`));
  return wrap;
}

const SUGGESTIONS = ["این پروژه چه کاری انجام می‌دهد؟", "کد انتخاب‌شده را توضیح بده", "برای این فایل تست بنویس", "باگ‌های احتمالی این فایل را پیدا کن"];

function messagesView(s: UiState): HTMLElement {
  const list = h("div", { class: "messages", id: "messages" });
  if (!s.messages.length) {
    const chips = SUGGESTIONS.map((t) => {
      const b = h("button", { class: "suggestion" }, t);
      b.onclick = () => send({ type: "send", text: t });
      return b;
    });
    list.append(h("div", { class: "empty hero-wrap", dir: "rtl" }, heroStage("sm"), logoMark("small"), h("div", { class: "logo small" }, "هوشی"), h("p", {}, "دربارهٔ کدتان بپرسید. فایل باز یا متن انتخاب‌شده خودکار پیوست می‌شود."), h("div", { class: "suggestions" }, ...chips)));
  }
  s.messages.forEach((m, i) => list.append(messageView(m, i, i === s.messages.length - 1)));
  if (s.compacting) list.append(h("div", { class: "marker" }, "در حال خلاصه‌سازی گفتگو…"));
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
    const det = h("details", { class: "marker summary" }, h("summary", {}, `🗜 تاریخچه فشرده شد${m.compact ? ` (≈${fa(m.compact.before)} → ≈${fa(m.compact.after)} توکن)` : ""}`), h("div", { class: "markdown", dir: "auto" }));
    (det.querySelector(".markdown") as HTMLElement).innerHTML = renderMarkdown(m.content);
    const el = h("div", { class: "msg summary", "data-index": String(index) });
    el.append(det);
    return el;
  }
  const el = h("div", { class: `msg ${m.role}`, "data-index": String(index) });
  if (m.pictures?.length) el.append(h("div", { class: "msg-pictures" }, ...m.pictures.map((src) => h("img", { class: "msg-picture", src, alt: "", dir: "ltr" }))));
  if (m.context?.length) el.append(h("div", { class: "msg-context" }, ...m.context.map((c) => h("span", { class: "chip static", dir: "ltr" }, `📎 ${c}`))));
  el.append(messageBody(m, last));
  if (m.queued) el.append(h("div", { class: "meta queued" }, "⏳ پس از پایان مرحلهٔ فعلی ارسال می‌شود"));
  return el;
}

function messageBody(m: UiMessage, last: boolean): HTMLElement {
  const body = h("div", { class: "msg-body" });
  if (m.role === "user") {
    body.append(h("div", { class: "text", dir: "auto" }, m.content));
    return body;
  }
  if (m.notice) body.append(h("div", { class: "notice", dir: "rtl" }, `ℹ️ ${m.notice}`));
  if (m.reasoning && state?.showReasoning !== false) {
    const det = h("details", { class: "reasoning", open: m.pending && !m.content ? true : undefined }, h("summary", {}, m.pending && !m.content ? "در حال فکر کردن…" : "روند فکر کردن"), h("div", { class: "text", dir: "auto" }, m.reasoning));
    body.append(det);
  }
  const content = h("div", { class: "markdown", dir: "auto" });
  content.innerHTML = renderMarkdown(m.content);
  body.append(content);
  if (m.steps?.length) body.append(stepsView(m.steps));
  if (m.pending && !m.content && !m.reasoning) body.append(h("div", { class: "typing" }, h("span"), h("span"), h("span")));
  if (m.error) {
    const err = h("div", { class: "error", dir: "rtl" }, h("span", {}, `⚠️ ${m.error}`));
    if (m.errorAction === "update") {
      err.append(h("span", { class: "hint inline" }, "افزونه را از بخش Extensions به‌روزرسانی کنید."));
    } else if (m.errorAction === "billing") {
      const b = h("button", { class: "link" }, state?.mode === "apikey" ? "شارژ کیف پول API" : "ارتقای پلن");
      b.onclick = () => send({ type: "openBilling" });
      err.append(b);
    } else if (m.errorAction === "signin") {
      const b = h("button", { class: "link" }, "ورود دوباره");
      b.onclick = () => send({ type: "signIn" });
      err.append(b);
    }
    if (last) {
      const r = h("button", { class: "link" }, "تلاش دوباره");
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
  read_file: "خواندن",
  search: "جستجو",
  edit_file: "ویرایش",
  write_file: "نوشتن فایل",
  run_command: "اجرای فرمان",
  get_diagnostics: "خطاها",
  spawn_agents: "ایجنت‌ها",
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
    h("span", {}, `ایجنت‌ها (${fa(s.agents.length)})`),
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
      const icon = a.status === "ok" ? "✓" : a.status === "error" ? "✗" : a.status === "awaiting" ? "⏸" : "⋯";
      const meta = a.status === "awaiting" ? "منتظر تأیید" : a.status === "running" ? a.last ?? "در حال کار" : a.status === "ok" ? "پایان یافت" : a.last || "خطا";
      panel.append(
        h("div", { class: `agent ${a.status}` },
          h("span", { class: "agent-icon" }, icon),
          h("span", { class: "agent-title", dir: "auto" }, a.title),
          h("span", { class: "agent-meta", dir: "auto" }, [a.steps ? `${fa(a.steps)} فراخوانی` : undefined, meta].filter(Boolean).join(" · ")),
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
    const icon = a.status === "ok" ? "✓" : a.status === "error" ? "✗" : a.status === "awaiting" ? "⏸" : "⋯";
    const meta = [a.steps ? `${fa(a.steps)} فراخوانی` : undefined, a.status === "awaiting" ? "منتظر تأیید" : a.last].filter(Boolean).join(" · ");
    box.append(h("div", { class: `agent ${a.status}` }, h("span", { class: "agent-icon" }, icon), h("span", { class: "agent-title", dir: "auto" }, a.title), meta ? h("span", { class: "agent-meta", dir: "auto" }, meta) : undefined));
    // a command/secret approval must be answerable right here, or the agent waits forever
    if (a.approval && a.approval.kind !== "edit") box.append(agentApproval(a.approval));
  }
  return box;
}

function agentApproval(a: NonNullable<UiSubagent["approval"]>): HTMLElement {
  const label = a.kind === "command" ? "این ایجنت می‌خواهد این فرمان را در ریشهٔ پروژه اجرا کند:" : "این ایجنت می‌خواهد به یک فایل احتمالاً محرمانه دسترسی پیدا کند:";
  const btn = (text: string, decision: "accept" | "reject", cls: string) => {
    const b = h("button", { class: cls }, text);
    b.onclick = () => send({ type: "approve", id: a.id, decision });
    return b;
  };
  return h("div", { class: "approval agent-approval", dir: "rtl" }, h("div", {}, label), h("pre", { class: "approval-detail", dir: "ltr" }, a.detail), h("div", { class: "approval-actions" }, btn(a.kind === "command" ? "اجرا" : "اجازه", "accept", "primary small"), btn("رد", "reject", "secondary small")));
}

function stepsView(steps: UiToolStep[]): HTMLElement {
  const box = h("div", { class: "steps" });
  for (const st of steps) {
    const icon = st.status === "ok" ? "✓" : st.status === "error" ? "✗" : st.status === "awaiting" ? "⏸" : "⋯";
    const det = h("details", { class: `step ${st.status}`, open: openSteps.has(st.id) || st.status === "awaiting" ? true : undefined });
    det.addEventListener("toggle", () => ((det as HTMLDetailsElement).open ? openSteps.add(st.id) : openSteps.delete(st.id)));
    det.append(h("summary", {}, h("span", { class: "step-icon" }, icon), h("span", { class: "step-name" }, TOOL_LABELS[st.name] ?? st.name), h("span", { class: "step-arg", dir: "ltr" }, st.summary)));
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
    a.kind === "edit" ? "تغییر پیشنهادی در تب تفاوت (diff) باز شده است. اعمال شود؟" : a.kind === "command" ? "هوشی می‌خواهد این فرمان را در ریشهٔ پروژه اجرا کند:" : "هوشی می‌خواهد به یک فایل احتمالاً محرمانه دسترسی پیدا کند:";
  const box = h("div", { class: "approval", dir: "rtl" }, h("div", {}, text));
  if (a.kind !== "edit") box.append(h("pre", { class: "approval-detail", dir: "ltr" }, a.detail));
  const row = h("div", { class: "approval-actions" }, btn(a.kind === "command" ? "اجرا" : a.kind === "edit" ? "پذیرفتن" : "اجازه", "accept", "primary small"), btn("رد", "reject", "secondary small"));
  if (a.kind === "edit") row.append(btn("پذیرفتن و رفتن به حالت «ویرایش خودکار»", "always", "link"));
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
    btn.textContent = "✓";
    setTimeout(() => (btn.textContent = "کپی"), 1200);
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
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    void sendFiles(files);
  };
  ta.ondragover = (e) => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  };
  ta.ondrop = (e) => {
    const files = [...(e.dataTransfer?.files ?? [])];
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

function buildComposer(): HTMLElement {
  const ta = inputElement();
  const plus = h("button", { class: "icon pill-icon", title: "پیوست", "data-menu": "plus" });
  plus.append(icon("plus"));
  plus.onclick = () => toggleMenu("plus");
  const slash = h("button", { class: "icon pill-icon boxed", title: "دستورات", "data-menu": "slash" });
  slash.append(icon("slash"));
  slash.onclick = () => toggleMenu("slash");

  const modelName = h("span", { class: "pill-name" });
  const modelSub = h("span", { class: "pill-sub" });
  const modelPill = h("button", { class: "pill", title: "انتخاب مدل", "data-menu": "model", dir: "ltr" }, modelName, modelSub);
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
  const wrap = h("div", { class: "composer" }, slashBox, menuBox, h("div", { class: "composer-box" }, chipBox, ta, bar));
  composerUi = { wrap, modelName, modelSub, modePill, agentsPill, agentsPillCount, modeLabel, action, chipBox, slashBox, menuBox };
  return wrap;
}

/** Refresh what the composer shows without replacing a single node. */
function updateComposer(s: UiState): void {
  const c = composerUi;
  if (!c) return;
  const ta = inputElement();
  ta.placeholder = s.busy ? "در حال کار… (پیام بعدی پس از پایان ارسال می‌شود)" : "از هوشی بپرسید یا بگویید چه کاری انجام دهد…  (/ برای دستورات)";

  const current = s.models.find((m) => m.id === s.model);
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
  c.action.title = s.busy ? "توقف" : "ارسال (Enter)";
  const want = s.busy ? "stop" : "up";
  if (c.action.dataset.icon !== want) {
    c.action.dataset.icon = want;
    c.action.replaceChildren(icon(want));
  }
  setTimeout(renderMenu);
}

function agentReason(s: UiState): HTMLElement {
  const row = h("div", { class: "agent-reason", dir: "rtl" }, h("span", {}, s.agent.reason!));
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

function menuItem(opts: { icon?: string; label: string; desc?: string; selected?: boolean; disabled?: boolean; ltr?: boolean; onClick: () => void }): HTMLElement {
  const b = h("button", { class: `menu-item${opts.selected ? " selected" : ""}`, disabled: opts.disabled, role: "menuitem" });
  if (opts.icon) b.append(icon(opts.icon, "ic menu-ic"));
  b.append(h("span", { class: "menu-text" }, h("span", { class: "menu-label", dir: opts.ltr ? "ltr" : "auto" }, opts.label), opts.desc ? h("span", { class: "menu-desc", dir: "auto" }, opts.desc) : undefined));
  if (opts.selected) b.append(icon("check", "ic menu-check"));
  b.onclick = () => {
    if (opts.disabled) return;
    opts.onClick();
  };
  return b;
}

function plusMenu(): HTMLElement[] {
  return [
    menuItem({ icon: "upload", label: "پیوست فایل", desc: "انتخاب فایل از رایانه", onClick: () => (closeMenu(), send({ type: "attachFromDisk" })) }),
    menuItem({ icon: "file", label: "اشاره به فایل", desc: "جستجو در فایل‌های پروژه (@)", onClick: () => (closeMenu(), send({ type: "attachFile" })) }),
  ];
}

function slashMenu(): HTMLElement[] {
  return [
    h("div", { class: "menu-head" }, h("span", {}, "دستورات")),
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
  const row = h("div", { class: "effort-row", title: "میزان فکر کردن مدل (reasoning effort)" }, icon("gauge", "ic menu-ic"), h("span", { class: "menu-label" }, "میزان فکر "), h("span", { class: "menu-desc inline" }, `(${effortLabel(s.effort)})`), h("span", { class: "spacer" }));
  const dots = h("div", { class: "effort-dots", dir: "ltr", role: "radiogroup" });
  for (const [v, label] of EFFORT_OPTIONS) {
    const d = h("button", { class: `dot${v === s.effort ? " on" : ""}`, title: label, role: "radio", "aria-checked": v === s.effort ? "true" : "false" });
    d.onclick = () => send({ type: "setEffort", effort: v });
    dots.append(d);
  }
  row.append(dots);
  return row;
}

function modelMenu(s: UiState): HTMLElement[] {
  const out: HTMLElement[] = [h("div", { class: "menu-head" }, h("span", {}, "انتخاب مدل"))];
  if (s.models.length > 8) {
    const f = h("input", { class: "menu-filter", placeholder: "جستجوی مدل…", dir: "auto", value: modelFilter }) as HTMLInputElement;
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
      items.push(h("div", { class: "menu-group" }, group));
    }
    const ctx = m.contextWindow ? `زمینه ${m.contextWindow >= 1_000_000 ? `${fa(m.contextWindow / 1_000_000, 1)}M` : `${fa(Math.round(m.contextWindow / 1000))}K`}` : undefined;
    const caps = [m.tools ? "عامل" : "فقط چت", m.reasoning ? "فکر" : undefined].filter(Boolean).join("، ");
    const desc = [m.allowed ? m.hint : "در دسترس نیست", ctx, caps].filter(Boolean).join(" · ");
    items.push(
      menuItem({
        icon: m.allowed ? undefined : "lock",
        label: m.name,
        desc,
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
  const out: HTMLElement[] = [h("div", { class: "menu-head" }, h("span", {}, "حالت‌ها"), h("span", { class: "spacer" }), h("span", { class: "kbd-hint", dir: "ltr" }, h("kbd", {}, "⇧"), " + ", h("kbd", {}, "tab")), h("span", { class: "menu-desc inline" }, " برای تغییر"))];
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
    const b = h("button", { class: "slash-item", dir: "ltr" }, h("span", { class: "slash-name" }, `/${c.name}`), c.args ? h("span", { class: "slash-args" }, ` ${c.args}`) : undefined, h("span", { class: "slash-desc", dir: "rtl" }, c.description));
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
  return h("div", { class: "plan-actions", dir: "rtl" }, h("span", {}, "طرح آماده است."), h("span", { class: "spacer" }), manual, run);
}

function renderChips(): void {
  const box = document.getElementById("chips");
  if (!box || !state) return;
  const s = state;
  const items: HTMLElement[] = [];
  if (s.editorLabel) {
    const chip = h("button", { class: `chip${s.includeEditor ? " on" : ""}`, dir: "ltr", title: s.includeEditor ? "پیوست می‌شود — کلیک برای حذف" : "پیوست نمی‌شود — کلیک برای افزودن" }, `${s.includeEditor ? "👁" : "⊘"} ${s.editorLabel}`);
    chip.onclick = () => send({ type: "toggleEditor" });
    items.push(chip);
  }
  s.attachments.forEach((a, i) => {
    const chip = h("span", { class: "chip on", dir: "ltr", title: a.path }, `📎 ${a.label} `);
    const x = h("button", { class: "chip-x", title: "حذف" }, "✕");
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
    { class: `meter ${s.context.level}`, title: `زمینهٔ ارسالی ≈ ${fa(s.context.used)} از ${fa(s.context.window)} توکنِ قابل‌استفاده (پنجره منهای جای پاسخ مدل)${s.context.level !== "ok" ? " — گفتگو دارد پر می‌شود؛ خودکار فشرده می‌شود یا /compact را بزنید" : ""}` },
    h("span", { class: "meter-bar" }, h("span", { class: "meter-fill", style: `width:${pct}%` })),
    ` ${fa(pct)}٪`,
  );
  const compact = h("button", { class: "link", title: "خلاصه کردن تاریخچه برای آزاد کردن زمینه (/compact)", disabled: s.busy || s.compacting || s.messages.length < 5 }, "فشرده‌سازی");
  compact.onclick = () => send({ type: "compact" });
  const acc = h(
    "button",
    { class: s.lowBalance ? "link warn" : "link", title: `${s.accountDetail ?? ""}\nکلیک: ${s.mode === "apikey" ? "شارژ کیف پول API" : "پلن‌ها و ارتقا"}` },
    s.account ? `${s.lowBalance ? "⚠️ " : ""}${s.mode === "apikey" ? "کیف API" : "پلن"}: ${s.account}` : "",
  );
  acc.onclick = () => send({ type: "openBilling" });
  return h(
    "div",
    { class: "footer", dir: "rtl" },
    h("span", {}, s.mode === "apikey" ? "🔑 کلید API" : `👤 ${s.userName ?? "حساب هوشی"}`),
    meter,
    compact,
    h("span", { class: "spacer" }),
    s.session ? h("span", { class: "session" }, s.session) : undefined,
    acc,
  );
}

function runSlash(name: string, arg: string): void {
  if (name === "model" && !arg) return toggleMenu("model");
  if ((name === "mode" || name === "effort") && !arg) return toggleMenu("mode");
  if (name === "usage") {
    showUsage = true;
    showHistory = false;
    usage = { ...usage, loading: true };
    render();
  }
  send({ type: "slash", name, arg });
}

function submit(): void {
  const ta = document.querySelector<HTMLTextAreaElement>("#input");
  if (!ta || !state || state.busy) return;
  const text = ta.value.trim();
  if (!text) return;
  ta.value = "";
  saveDraft();
  autosize(ta);
  renderSlashMenu(ta);
  focusComposer = true;
  const slash = text.match(/^\/([a-z]+)(?:\s+([\s\S]*))?$/i);
  const cmd = slash && SLASH_COMMANDS.find((c) => c.name.toLowerCase() === slash[1].toLowerCase());
  if (cmd) return runSlash(cmd.name, (slash![2] ?? "").trim());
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
