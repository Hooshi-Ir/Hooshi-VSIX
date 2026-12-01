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
import type { FromWebview, ToWebview, UiMessage, UiState } from "../src/protocol";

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
      render();
      break;
  }
});

// ------------------------------------------------------------------ rendering

function h(tag: string, attrs: Record<string, string | boolean | undefined> = {}, ...children: (Node | string | undefined | false)[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === "class") el.className = String(v);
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
  return h("div", { class: "chat" }, topBar(s), showHistory ? historyPanel(s) : messagesView(s), composer(s), footer(s));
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

  const hist = h("button", { class: "icon", title: "تاریخچه" }, "🕘");
  hist.onclick = () => {
    showHistory = !showHistory;
    render();
  };
  const fresh = h("button", { class: "icon", title: "گفتگوی جدید" }, "＋");
  fresh.onclick = () => {
    showHistory = false;
    send({ type: "newChat" });
  };
  return h("div", { class: "topbar" }, select, hist, fresh);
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
  list.addEventListener("click", onMessageClick);
  return list;
}

function messageView(m: UiMessage, index: number, last: boolean): HTMLElement {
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
  if (m.reasoning) {
    const det = h("details", { class: "reasoning", open: m.pending && !m.content ? true : undefined }, h("summary", {}, m.pending && !m.content ? "در حال فکر کردن…" : "روند فکر کردن"), h("div", { class: "text", dir: "auto" }, m.reasoning));
    body.append(det);
  }
  const content = h("div", { class: "markdown", dir: "auto" });
  content.innerHTML = renderMarkdown(m.content);
  body.append(content);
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
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  setTimeout(() => autosize(ta));
  const action = s.busy ? h("button", { class: "send stop", title: "توقف" }, "■") : h("button", { class: "send", title: "ارسال" }, "➤");
  action.onclick = () => (s.busy ? send({ type: "stop" }) : submit());
  return h("div", { class: "composer" }, h("div", { class: "chips", id: "chips" }), h("div", { class: "input-row" }, ta, action));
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
  return h("div", { class: "footer", dir: "rtl" }, h("span", {}, s.mode === "apikey" ? "🔑 کلید API" : `👤 ${s.userName ?? "اشتراک هوشی"}`), acc);
}

function submit(): void {
  const ta = document.querySelector<HTMLTextAreaElement>("#input");
  if (!ta || !state || state.busy) return;
  const text = ta.value.trim();
  if (!text) return;
  ta.value = "";
  saveDraft();
  autosize(ta);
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
