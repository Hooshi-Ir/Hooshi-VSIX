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
import { SLASH_COMMANDS } from "../src/protocol";
import type { Effort, FromWebview, ToWebview, UiMessage, UiState, UiToolStep, UiUsage } from "../src/protocol";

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
    // model output is untrusted: never render raw HTML
    html({ text }) {
      return esc(text);
    },
  },
});

function renderMarkdown(src: string): string {
  return md.parse(src, { async: false }) as string;
}

// ------------------------------------------------------------------ state

let state: UiState | undefined;
let showHistory = false;
let showUsage = false;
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

function render(): void {
  if (!state) return;
  codeBlocks = [];
  app.replaceChildren(state.signedIn ? chatScreen(state) : signInScreen());
  renderChips();
  const list = document.getElementById("messages");
  if (list) list.scrollTop = list.scrollHeight;
  const ta = document.querySelector<HTMLTextAreaElement>("#input");
  if (ta && !state.busy) ta.focus();
}

function signInScreen(): HTMLElement {
  const btn1 = h("button", { class: "primary" }, "ورود با اشتراک هوشی");
  btn1.onclick = () => send({ type: "signIn" });
  const btn2 = h("button", { class: "secondary" }, "استفاده با کلید API");
  btn2.onclick = () => send({ type: "useApiKey" });
  return h(
    "div",
    { class: "welcome", dir: "rtl" },
    h("div", { class: "logo" }, "هوشی"),
    h("p", {}, "دستیار کدنویسی هوشی: Claude، GPT، Gemini و Grok داخل VS Code."),
    btn1,
    h("p", { class: "hint" }, "مصرف از اعتبار پلن ماهانهٔ شما. در مرورگر وارد هوشی می‌شوید و اتصال را تأیید می‌کنید."),
    btn2,
    h("p", { class: "hint" }, "پرداخت به‌ازای مصرف از کیف پول API (کلید hk-…)."),
  );
}

function chatScreen(s: UiState): HTMLElement {
  return h("div", { class: "chat" }, topBar(s), showUsage ? usagePanel() : showHistory ? historyPanel(s) : messagesView(s), composer(s), footer(s));
}

function topBar(s: UiState): HTMLElement {
  const select = h("select", { id: "model", title: "انتخاب مدل" }) as HTMLSelectElement;
  const groups = new Map<string, HTMLOptGroupElement>();
  for (const m of s.models) {
    let g = groups.get(m.provider);
    if (!g) {
      g = h("optgroup", { label: m.providerName }) as HTMLOptGroupElement;
      groups.set(m.provider, g);
      select.append(g);
    }
    g.append(h("option", { value: m.id, disabled: !m.allowed, selected: m.id === s.model, title: m.allowed ? m.hint ?? m.id : "نیازمند ارتقای پلن" }, m.allowed ? m.name : `🔒 ${m.name}`));
  }
  if (!s.models.length) select.append(h("option", { value: s.model, selected: true }, s.model));
  select.onchange = () => send({ type: "setModel", id: select.value });

  let effort: HTMLElement | undefined;
  if (s.showEffort) {
    const e = h("select", { id: "effort", class: "effort", title: "میزان فکر کردن مدل (reasoning effort)" }) as HTMLSelectElement;
    for (const [v, label] of EFFORT_OPTIONS) e.append(h("option", { value: v, selected: v === s.effort }, label));
    e.onchange = () => send({ type: "setEffort", effort: e.value as Effort });
    effort = e;
  }
  const hist = h("button", { class: `icon${showHistory ? " active" : ""}`, title: "تاریخچه" }, "🕘");
  hist.onclick = () => {
    showHistory = !showHistory;
    showUsage = false;
    render();
  };
  const use = h("button", { class: `icon${showUsage ? " active" : ""}`, title: "مصرف و اعتبار" }, "📊");
  use.onclick = () => {
    showUsage = !showUsage;
    showHistory = false;
    if (showUsage) {
      usage = { ...usage, loading: true };
      send({ type: "loadUsage" });
    }
    render();
  };
  const fresh = h("button", { class: "icon", title: "گفتگوی جدید" }, "＋");
  fresh.onclick = () => {
    showHistory = false;
    showUsage = false;
    send({ type: "newChat" });
  };
  const tab = document.body.classList.contains("view") ? h("button", { class: "icon", title: "باز کردن در تب ویرایشگر" }, "⧉") : undefined;
  if (tab) tab.onclick = () => send({ type: "openInEditor" });
  return h("div", { class: "topbar" }, select, effort, use, hist, tab, fresh);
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
  ["auto", "فکر: خودکار"],
  ["low", "فکر: کم"],
  ["medium", "فکر: متوسط"],
  ["high", "فکر: زیاد"],
  ["xhigh", "فکر: خیلی زیاد"],
];

const fa = (n: number, digits = 0) => n.toLocaleString("fa-IR", { maximumFractionDigits: digits });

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
  box.append(h("div", { class: "section-title row" }, h("span", {}, "مصرف و اعتبار"), h("span", { class: "spacer" }), refresh, close));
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
  if (u.credits) {
    const pct = u.credits.total ? Math.max(0, Math.min(100, (u.credits.remaining / u.credits.total) * 100)) : 0;
    box.append(
      h("div", { class: "card" },
        h("div", { class: "row" }, h("strong", {}, `پلن ${u.plan ?? "—"}`), h("span", { class: "spacer" }), u.endsAt ? h("span", { class: "hint inline" }, `تا ${new Date(u.endsAt).toLocaleDateString("fa-IR")}`) : undefined),
        h("div", { class: "bar", title: `${fa(pct)}٪ باقی‌مانده` }, h("div", { class: `bar-fill${pct < 15 ? " low" : ""}`, style: `width:${pct.toFixed(1)}%` })),
        h("div", { class: "hint inline" }, `${fa(u.credits.remaining)} از ${fa(u.credits.total)} اعتبار باقی‌مانده (${fa(u.credits.used)} مصرف‌شده)`),
      ),
    );
  }
  if (u.balance != null) {
    const low = u.minRequired != null && u.balance < u.minRequired;
    const charge = h("button", { class: "link" }, "شارژ کیف پول");
    charge.onclick = () => send({ type: "openBilling" });
    box.append(h("div", { class: "card" }, h("div", { class: "row" }, h("strong", {}, `موجودی کیف پول API: ${fa(u.balance)} تومان`), h("span", { class: "spacer" }), charge), low ? h("div", { class: "hint inline warn" }, "موجودی کمتر از حداقل لازم برای درخواست است.") : undefined));
  }
  box.append(
    h("div", { class: "stats" },
      stat("درخواست", fa(u.totals.requests)),
      stat("توکن ورودی", fa(u.totals.inputTokens)),
      stat("توکن خروجی", fa(u.totals.outputTokens)),
      stat(unit === "تومان" ? "هزینه (تومان)" : "اعتبار", fa(u.totals.amount, unit === "تومان" ? 0 : 1)),
    ),
  );
  box.append(h("div", { class: "section-title" }, `${fa(u.days)} روز گذشته`), dailyChart(u));
  if (u.byModel.length) {
    const table = h("table", { class: "models-table" }, h("thead", {}, h("tr", {}, h("th", {}, "مدل"), h("th", {}, "درخواست"), h("th", {}, "توکن ورودی/خروجی"), h("th", {}, unit))));
    const body = h("tbody");
    for (const m of u.byModel) body.append(h("tr", {}, h("td", { dir: "ltr", class: "model" }, m.model.split("/").pop() ?? m.model), h("td", {}, fa(m.requests)), h("td", {}, `${fa(m.inputTokens)} / ${fa(m.outputTokens)}`), h("td", {}, fa(m.amount, unit === "تومان" ? 0 : 1))));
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
  wrap.append(h("div", { class: "hint inline" }, `بیشترین مصرف روزانه: ${fa(max, 1)} ${u.unit}`));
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
    list.append(h("div", { class: "empty", dir: "rtl" }, h("div", { class: "logo small" }, "هوشی"), h("p", {}, "دربارهٔ کدتان بپرسید. فایل باز یا متن انتخاب‌شده خودکار پیوست می‌شود."), h("div", { class: "suggestions" }, ...chips)));
  }
  s.messages.forEach((m, i) => list.append(messageView(m, i, i === s.messages.length - 1)));
  if (s.compacting) list.append(h("div", { class: "marker" }, "در حال خلاصه‌سازی گفتگو…"));
  list.addEventListener("click", onMessageClick);
  return list;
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
  if (m.context?.length) el.append(h("div", { class: "msg-context" }, ...m.context.map((c) => h("span", { class: "chip static", dir: "ltr" }, `📎 ${c}`))));
  el.append(messageBody(m, last));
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
    if (m.errorAction === "billing") {
      const b = h("button", { class: "link" }, "خرید / شارژ اعتبار");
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
};

function stepsView(steps: UiToolStep[]): HTMLElement {
  const box = h("div", { class: "steps" });
  for (const st of steps) {
    const icon = st.status === "ok" ? "✓" : st.status === "error" ? "✗" : st.status === "awaiting" ? "⏸" : "⋯";
    const det = h("details", { class: `step ${st.status}`, open: openSteps.has(st.id) || st.status === "awaiting" ? true : undefined });
    det.addEventListener("toggle", () => ((det as HTMLDetailsElement).open ? openSteps.add(st.id) : openSteps.delete(st.id)));
    det.append(h("summary", {}, h("span", { class: "step-icon" }, icon), h("span", { class: "step-name" }, TOOL_LABELS[st.name] ?? st.name), h("span", { class: "step-arg", dir: "ltr" }, st.summary)));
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
  if (a.kind === "edit") row.append(btn("پذیرفتن همهٔ ویرایش‌های این گفتگو", "always", "link"));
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

// streaming: re-render only the message being streamed, at most once per frame
const dirty = new Set<number>();
let frame = 0;
function scheduleMessage(index: number): void {
  dirty.add(index);
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    const list = document.getElementById("messages");
    if (!list || !state) return;
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    for (const i of dirty) {
      const el = list.querySelector<HTMLElement>(`.msg[data-index="${i}"]`);
      const m = state.messages[i];
      if (!el || !m) continue;
      // code block indexes of earlier messages stay valid; rebuild this message's entries
      el.querySelector(".msg-body")?.replaceWith(messageBody(m, i === state.messages.length - 1));
    }
    dirty.clear();
    if (nearBottom) list.scrollTop = list.scrollHeight;
  });
}

function composer(s: UiState): HTMLElement {
  const ta = h("textarea", { id: "input", rows: "1", dir: "auto", placeholder: "سؤالتان را بنویسید… (Enter ارسال، Shift+Enter خط جدید)" }) as HTMLTextAreaElement;
  ta.value = vscode.getState()?.draft ?? "";
  ta.oninput = () => {
    autosize(ta);
    saveDraft();
  };
  ta.onkeydown = (e) => {
    const menu = slashMatches(ta.value);
    if (menu.length && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !/\s/.test(ta.value.trim())  && !SLASH_COMMANDS.some((c) => `/${c.name}` === ta.value.trim())))) {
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
  ta.addEventListener("input", () => renderSlashMenu(ta));
  setTimeout(() => autosize(ta));
  const action = s.busy ? h("button", { class: "send stop", title: "توقف" }, "■") : h("button", { class: "send", title: "ارسال" }, "➤");
  action.onclick = () => (s.busy ? send({ type: "stop" }) : submit());
  return h("div", { class: "composer" }, h("div", { class: "slash-menu", id: "slash" }), h("div", { class: "chips", id: "chips" }), h("div", { class: "input-row" }, ta, action), toolbar(s));
}

function slashMatches(value: string): typeof SLASH_COMMANDS {
  const m = value.match(/^\/(\S*)$/);
  if (!m) return [];
  return SLASH_COMMANDS.filter((c) => c.name.startsWith(m[1].toLowerCase()));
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

/** agent status, auto-accept toggle, context meter and compact button */
function toolbar(s: UiState): HTMLElement {
  const bar = h("div", { class: "toolbar", dir: "rtl" });
  if (s.agent.enabled) {
    bar.append(h("span", { class: "badge", title: s.agent.trusted ? "هوشی می‌تواند فایل‌های پروژه را بخواند، جستجو کند و با تأیید شما ویرایش کند یا فرمان اجرا کند." : "فضای کاری غیرمطمئن (Restricted Mode): فقط خواندن و جستجو" }, s.agent.trusted ? "🛠 عامل" : "🔒 فقط‌خواندنی"));
    if (s.agent.trusted) {
      const auto = h("label", { class: "toggle", title: "ویرایش‌های این گفتگو بدون نمایش diff و تأیید اعمال شوند (فرمان‌ها همچنان تأیید می‌خواهند)" });
      const cb = h("input", { type: "checkbox", checked: s.agent.autoAccept }) as HTMLInputElement;
      cb.onchange = () => send({ type: "toggleAutoAccept" });
      auto.append(cb, " پذیرش خودکار ویرایش‌ها");
      bar.append(auto);
    }
  } else if (s.agent.reason) {
    bar.append(h("span", { class: "badge off", title: s.agent.reason }, "💬 فقط چت"));
    // say *why* right there (not only in a tooltip) and offer the one-click fix
    bar.append(h("span", { class: "agent-reason" }, s.agent.reason));
    if (s.agent.fix) {
      const label = { openFolder: "📂 باز کردن پوشهٔ پروژه", enableAgent: "🛠 روشن کردن حالت عامل", pickModel: "تغییر مدل" }[s.agent.fix];
      const fix = h("button", { class: "link-btn" }, label);
      fix.onclick = () => send({ type: "agentFix", fix: s.agent.fix! });
      bar.append(fix);
    }
  }
  bar.append(h("span", { class: "spacer" }));
  const pct = Math.min(100, Math.round((s.context.used / Math.max(1, s.context.window)) * 100));
  const meter = h("span", { class: `meter ${s.context.level}`, title: `زمینهٔ ارسالی ≈ ${fa(s.context.used)} از ${fa(s.context.window)} توکن${s.context.level !== "ok" ? " — برای ادامهٔ بهتر، گفتگو را فشرده کنید (/compact)" : ""}` }, h("span", { class: "meter-bar" }, h("span", { class: "meter-fill", style: `width:${pct}%` })), ` ${fa(pct)}٪`);
  bar.append(meter);
  const compact = h("button", { class: "icon small-text", title: "فشرده‌سازی تاریخچه (/compact)", disabled: s.busy || s.compacting || s.messages.length < 5 }, "🗜");
  compact.onclick = () => send({ type: "compact" });
  bar.append(compact);
  return bar;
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
  const add = h("button", { class: "chip add", title: "افزودن فایل از پروژه" }, "@ فایل");
  add.onclick = () => send({ type: "attachFile" });
  items.push(add);
  box.replaceChildren(...items);
}

function footer(s: UiState): HTMLElement {
  const acc = h("button", { class: "link", title: s.accountDetail ?? "" }, s.account ? `${s.mode === "apikey" ? "کیف API" : "اعتبار"}: ${s.account}` : "");
  acc.onclick = () => send({ type: "openBilling" });
  return h("div", { class: "footer", dir: "rtl" }, h("span", {}, s.mode === "apikey" ? "🔑 کلید API" : `👤 ${s.userName ?? "اشتراک هوشی"}`), s.session ? h("span", { class: "session" }, s.session) : undefined, acc);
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
  const slash = text.match(/^\/([a-z]+)(?:\s+([\s\S]*))?$/i);
  if (slash && SLASH_COMMANDS.some((c) => c.name === slash[1].toLowerCase())) {
    const name = slash[1].toLowerCase();
    if (name === "usage") {
      showUsage = true;
      showHistory = false;
      usage = { ...usage, loading: true };
      render();
    }
    send({ type: "slash", name, arg: (slash[2] ?? "").trim() });
    return;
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
