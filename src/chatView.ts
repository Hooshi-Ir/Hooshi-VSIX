import * as crypto from "crypto";
import * as vscode from "vscode";
import { ChatMessage, HooshiError } from "./api";
import { AuthManager } from "./auth";
import { billingUrl, config } from "./config";
import { DiffManager } from "./diff";
import { ModelStore, PROVIDER_NAMES } from "./models";
import { codeBlockFor, fence, relPath, systemPrompt } from "./prompts";
import { FromWebview, ToWebview, UiMessage, UiState } from "./protocol";

const STORE_KEY = "hooshi.conversations";
const CURRENT_KEY = "hooshi.currentConversation";
const MAX_CONVERSATIONS = 30;
const MAX_ATTACH_BYTES = 200_000;
const MAX_HISTORY_MESSAGES = 24;
const MAX_STORED_API_CONTENT = 120_000;

interface StoredMessage extends UiMessage {
  /** what was actually sent to the model (text + attached context) */
  apiContent?: string;
}

interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: StoredMessage[];
}

const fa = (n: number, digits = 0) => n.toLocaleString("fa-IR", { maximumFractionDigits: digits });

export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = "hooshi.chat";
  private view?: vscode.WebviewView;
  private ready = false;
  private queue: ToWebview[] = [];
  private conversation: Conversation;
  private abort?: AbortController;
  private attachments: vscode.Uri[] = [];
  private includeEditor = config.includeActiveFile();
  private lastEditor?: vscode.TextEditor;
  private signedIn = false;
  private readonly disposables: vscode.Disposable[] = [];
  private editorTimer?: NodeJS.Timeout;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly auth: AuthManager,
    private readonly models: ModelStore,
    private readonly diff: DiffManager,
  ) {
    const id = ctx.workspaceState.get<string>(CURRENT_KEY);
    this.conversation = this.conversations().find((c) => c.id === id) ?? this.blank();
    this.lastEditor = vscode.window.activeTextEditor;
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((e) => {
        if (e && e.document.uri.scheme !== "hooshi-proposed") this.lastEditor = e;
        this.postEditor();
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor === this.lastEditor) this.postEditor();
      }),
      auth.onDidChange(() => void this.pushState()),
      models.onDidChange(() => void this.pushState()),
    );
  }

  // ------------------------------------------------------------------ webview

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, "dist");
    view.webview.options = { enableScripts: true, localResourceRoots: [media, vscode.Uri.joinPath(this.ctx.extensionUri, "media")] };
    const nonce = crypto.randomBytes(16).toString("base64");
    const js = view.webview.asWebviewUri(vscode.Uri.joinPath(media, "webview.js"));
    const css = view.webview.asWebviewUri(vscode.Uri.joinPath(media, "webview.css"));
    const csp = [
      "default-src 'none'",
      `style-src ${view.webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${view.webview.cspSource} https: data:`,
      `font-src ${view.webview.cspSource}`,
    ].join("; ");
    view.webview.html = `<!doctype html>
<html lang="fa">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}">
<title>هوشی</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
    view.webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(m), undefined, this.disposables);
    view.onDidDispose(() => {
      this.view = undefined;
      this.ready = false;
    });
  }

  private post(msg: ToWebview): void {
    if (this.view && this.ready) void this.view.webview.postMessage(msg);
    else if (msg.type === "prefill" || msg.type === "showHistory") this.queue.push(msg);
  }

  private async state(): Promise<UiState> {
    this.signedIn = await this.auth.isSignedIn();
    return {
      signedIn: this.signedIn,
      mode: this.auth.mode,
      userName: this.auth.userName,
      models: this.models.models.map((m) => ({ id: m.id, name: m.name, provider: m.provider, providerName: PROVIDER_NAMES[m.provider] ?? m.provider, allowed: m.allowed, hint: m.hint })),
      model: this.models.current,
      account: this.models.account?.label,
      accountDetail: this.models.account?.detail ?? this.models.accountError,
      conversationId: this.conversation.id,
      messages: this.conversation.messages.map(({ apiContent: _omit, ...m }) => m),
      busy: !!this.abort,
      attachments: this.attachments.map((u) => ({ label: u.path.split("/").pop() ?? u.path, path: relPath(u) })),
      includeEditor: this.includeEditor,
      editorLabel: this.editorLabel(),
      history: this.conversations()
        .filter((c) => c.messages.length)
        .map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt })),
    };
  }

  private async pushState(): Promise<void> {
    if (this.view && this.ready) void this.view.webview.postMessage({ type: "state", state: await this.state() } satisfies ToWebview);
  }

  private postEditor(): void {
    clearTimeout(this.editorTimer);
    this.editorTimer = setTimeout(() => this.post({ type: "editor", label: this.editorLabel() }), 150);
  }

  private editorLabel(): string | undefined {
    const e = this.liveEditor();
    if (!e) return undefined;
    const name = e.document.uri.path.split("/").pop() ?? "";
    const s = e.selection;
    if (!s.isEmpty) return s.start.line === s.end.line ? `${name}:${s.start.line + 1}` : `${name}:${s.start.line + 1}-${s.end.line + 1}`;
    return name;
  }

  /** last focused text editor, if it is still open */
  private liveEditor(): vscode.TextEditor | undefined {
    const e = this.lastEditor;
    if (!e || e.document.isClosed) return vscode.window.activeTextEditor;
    return vscode.window.visibleTextEditors.includes(e) ? e : vscode.window.activeTextEditor ?? e;
  }

  // ------------------------------------------------------------------ public API (commands)

  async reveal(): Promise<void> {
    await vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`);
  }

  /** Ask a question from an editor command: `display` is shown, `apiText` (with code) is sent. */
  async ask(display: string, apiText: string, contextLabel?: string): Promise<void> {
    await this.reveal();
    await this.waitReady();
    await this.send(display, { apiText, contextLabels: contextLabel ? [contextLabel] : [], skipEditor: true });
  }

  /** Put text into the composer without sending. */
  async prefill(text: string): Promise<void> {
    await this.reveal();
    this.post({ type: "prefill", text });
  }

  async attachUris(uris: vscode.Uri[]): Promise<void> {
    for (const u of uris) if (!this.attachments.some((a) => a.toString() === u.toString())) this.attachments.push(u);
    await this.reveal();
    await this.pushState();
  }

  async newChat(): Promise<void> {
    this.abort?.abort();
    this.conversation = this.blank();
    this.attachments = [];
    await this.ctx.workspaceState.update(CURRENT_KEY, this.conversation.id);
    await this.pushState();
  }

  async showHistory(): Promise<void> {
    await this.reveal();
    this.post({ type: "showHistory" });
  }

  private waitReady(): Promise<void> {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve) => {
      const started = Date.now();
      const t = setInterval(() => {
        if (this.ready || Date.now() - started > 10_000) {
          clearInterval(t);
          resolve();
        }
      }, 50);
    });
  }

  // ------------------------------------------------------------------ messages from webview

  private async onMessage(m: FromWebview): Promise<void> {
    switch (m.type) {
      case "ready":
        this.ready = true;
        await this.pushState();
        for (const q of this.queue.splice(0)) void this.view?.webview.postMessage(q);
        if (this.signedIn && !this.models.models.length) void this.models.refresh();
        return;
      case "send":
        return this.send(m.text);
      case "stop":
        this.abort?.abort();
        return;
      case "retry":
        return this.retry();
      case "newChat":
        return this.newChat();
      case "setModel": {
        const info = this.models.models.find((x) => x.id === m.id);
        if (info && !info.allowed) {
          const up = await vscode.window.showWarningMessage(`«${info.name}» در پلن فعلی شما نیست.`, "ارتقای پلن");
          if (up) void vscode.env.openExternal(vscode.Uri.parse(billingUrl("subscription")));
          await this.pushState();
          return;
        }
        return this.models.setCurrent(m.id);
      }
      case "pickModel":
        return this.models.selectInteractive();
      case "signIn":
        await this.auth.signInWithSubscription();
        return this.models.refresh();
      case "useApiKey":
        await this.auth.signInWithApiKey();
        return this.models.refresh();
      case "openBilling":
        void vscode.env.openExternal(vscode.Uri.parse(billingUrl(this.auth.mode ?? "subscription")));
        return;
      case "openLink":
        if (/^https?:\/\//i.test(m.href)) void vscode.env.openExternal(vscode.Uri.parse(m.href));
        return;
      case "copy":
        await vscode.env.clipboard.writeText(m.code);
        void vscode.window.setStatusBarMessage("$(check) کد کپی شد", 2000);
        return;
      case "insert":
        return this.insert(m.code);
      case "apply":
        return this.apply(m.code, m.lang);
      case "newFile":
        return this.newFile(m.code, m.lang);
      case "attachFile":
        return this.pickFiles();
      case "removeAttachment":
        this.attachments.splice(m.index, 1);
        return this.pushState();
      case "toggleEditor":
        this.includeEditor = !this.includeEditor;
        return this.pushState();
      case "loadConversation": {
        const c = this.conversations().find((x) => x.id === m.id);
        if (!c) return;
        this.abort?.abort();
        this.conversation = c;
        await this.ctx.workspaceState.update(CURRENT_KEY, c.id);
        return this.pushState();
      }
      case "deleteConversation": {
        await this.ctx.workspaceState.update(STORE_KEY, this.conversations().filter((c) => c.id !== m.id));
        if (this.conversation.id === m.id) return this.newChat();
        return this.pushState();
      }
    }
  }

  // ------------------------------------------------------------------ chat

  private async send(text: string, opts: { apiText?: string; contextLabels?: string[]; skipEditor?: boolean } = {}): Promise<void> {
    text = text.trim();
    if (!text || this.abort) return;
    if (!(await this.auth.isSignedIn())) {
      void vscode.window.showWarningMessage("برای گفتگو ابتدا وارد هوشی شوید.");
      return;
    }
    const { block, labels } = await this.collectContext(opts.skipEditor);
    const apiBody = opts.apiText ?? text;
    const user: StoredMessage = {
      role: "user",
      content: text,
      context: [...(opts.contextLabels ?? []), ...labels],
      apiContent: block ? `<context>\n${block}\n</context>\n\n${apiBody}` : apiBody,
    };
    this.attachments = [];
    this.conversation.messages.push(user);
    if (this.conversation.messages.length === 1) this.conversation.title = text.replace(/\s+/g, " ").slice(0, 60);
    await this.run();
  }

  private async retry(): Promise<void> {
    if (this.abort) return;
    const msgs = this.conversation.messages;
    if (msgs.at(-1)?.role === "assistant") msgs.pop();
    if (msgs.at(-1)?.role !== "user") return;
    await this.run();
  }

  private async run(): Promise<void> {
    const cred = await this.auth.credential();
    if (!cred) return;
    const model = this.models.current;
    const history: ChatMessage[] = this.conversation.messages
      .filter((m) => !m.error && !m.pending && (m.content || m.apiContent))
      .slice(-MAX_HISTORY_MESSAGES)
      .map((m) => ({ role: m.role, content: m.apiContent ?? m.content }));
    const messages: ChatMessage[] = [{ role: "system", content: systemPrompt() }, ...history];

    const reply: StoredMessage = { role: "assistant", content: "", pending: true };
    this.conversation.messages.push(reply);
    const index = this.conversation.messages.length - 1;
    this.abort = new AbortController();
    await this.pushState();

    try {
      const r = await this.auth.client.chatStream(cred.mode, { model, messages, signal: this.abort.signal }, (d) => {
        if (d.content) reply.content += d.content;
        if (d.reasoning) reply.reasoning = (reply.reasoning ?? "") + d.reasoning;
        this.post({ type: "delta", index, ...d });
      });
      reply.content = r.content || reply.content;
      reply.reasoning = r.reasoning || reply.reasoning;
      const cost = r.meta?.credits != null ? `${fa(r.meta.credits, 2)} اعتبار` : r.meta?.cost != null ? `${fa(r.meta.cost)} تومان` : undefined;
      reply.meta = [this.models.displayName(model), cost].filter(Boolean).join(" · ");
      if (r.finishReason === "length") reply.meta += " · پاسخ به سقف طول رسید";
    } catch (e) {
      if ((e as Error).name === "AbortError") {
        reply.meta = `${this.models.displayName(model)} · متوقف شد`;
      } else {
        reply.error = (e as Error).message;
        if (e instanceof HooshiError) reply.errorAction = e.action;
      }
    } finally {
      reply.pending = false;
      this.abort = undefined;
      await this.save();
      await this.pushState();
      void this.models.refreshAccount();
    }
  }

  /** Selection / active file + @file attachments, within MAX_ATTACH_BYTES. */
  private async collectContext(skipEditor?: boolean): Promise<{ block: string; labels: string[] }> {
    const parts: string[] = [];
    const labels: string[] = [];
    let budget = MAX_ATTACH_BYTES;
    const add = (label: string, text: string) => {
      if (budget <= 0) return;
      const cut = text.length > budget ? text.slice(0, budget) + `\n… [truncated: context limit of ${MAX_ATTACH_BYTES / 1000}KB reached]` : text;
      budget -= cut.length;
      parts.push(cut);
      labels.push(label);
    };

    const editor = this.liveEditor();
    if (!skipEditor && this.includeEditor && editor) {
      const sel = editor.selection;
      add(this.editorLabel() ?? "editor", codeBlockFor(editor.document, sel.isEmpty ? undefined : sel, MAX_ATTACH_BYTES / 2));
    }
    for (const uri of this.attachments) {
      if (editor && !skipEditor && this.includeEditor && uri.toString() === editor.document.uri.toString()) continue;
      try {
        const doc = await vscode.workspace.openTextDocument(uri);
        add(uri.path.split("/").pop() ?? uri.path, codeBlockFor(doc));
      } catch {
        const bytes = await vscode.workspace.fs.readFile(uri).then((b) => Buffer.from(b).toString("utf8"), () => "");
        if (bytes) add(uri.path.split("/").pop() ?? uri.path, `File: ${relPath(uri)}\n${fence(bytes)}`);
      }
    }
    return { block: parts.join("\n\n"), labels };
  }

  private async pickFiles(): Promise<void> {
    const files = await vscode.workspace.findFiles("**/*", "{**/node_modules/**,**/.git/**,**/vendor/**,**/dist/**,**/build/**,**/.next/**}", 5000);
    if (!files.length) {
      const picked = await vscode.window.showOpenDialog({ canSelectMany: true, title: "افزودن فایل به گفتگو" });
      if (picked) await this.attachUris(picked);
      return;
    }
    const items = files
      .map((u) => ({ label: u.path.split("/").pop() ?? "", description: relPath(u), uri: u }))
      .sort((a, b) => a.description.localeCompare(b.description));
    const chosen = await vscode.window.showQuickPick(items, { canPickMany: true, matchOnDescription: true, title: "افزودن فایل به گفتگو (@file)", placeHolder: "نام فایل را جستجو کنید…" });
    if (chosen?.length) await this.attachUris(chosen.map((c) => c.uri));
  }

  // ------------------------------------------------------------------ code block actions

  private async insert(code: string): Promise<void> {
    const editor = this.liveEditor();
    if (!editor) return this.newFile(code, "");
    await vscode.window.showTextDocument(editor.document, editor.viewColumn);
    await editor.edit((b) => b.replace(editor.selection, code));
  }

  private async apply(code: string, lang: string): Promise<void> {
    const editor = this.liveEditor();
    if (!editor) return this.newFile(code, lang);
    const doc = editor.document;
    let range: vscode.Range;
    if (!editor.selection.isEmpty) {
      range = editor.selection;
    } else {
      const choice = await vscode.window.showQuickPick(
        [
          { label: "$(replace-all) جایگزینی کل فایل", detail: relPath(doc.uri), whole: true },
          { label: "$(insert) درج در محل نشانگر", detail: `خط ${editor.selection.active.line + 1}`, whole: false },
        ],
        { title: "اعمال کد پیشنهادی", placeHolder: "برای جایگزینی بخشی از فایل، ابتدا آن را در ویرایشگر انتخاب کنید." },
      );
      if (!choice) return;
      range = choice.whole ? new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)) : new vscode.Range(editor.selection.active, editor.selection.active);
    }
    await this.diff.preview(doc, range, code);
  }

  private async newFile(code: string, lang: string): Promise<void> {
    const doc = await vscode.workspace.openTextDocument({ content: code, language: languageId(lang) });
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  // ------------------------------------------------------------------ persistence

  private blank(): Conversation {
    const now = Date.now();
    return { id: crypto.randomUUID(), title: "گفتگوی جدید", createdAt: now, updatedAt: now, messages: [] };
  }

  private conversations(): Conversation[] {
    return this.ctx.workspaceState.get<Conversation[]>(STORE_KEY) ?? [];
  }

  private async save(): Promise<void> {
    this.conversation.updatedAt = Date.now();
    const slim: Conversation = {
      ...this.conversation,
      messages: this.conversation.messages.map((m) =>
        m.apiContent && m.apiContent.length > MAX_STORED_API_CONTENT ? { ...m, apiContent: m.apiContent.slice(0, MAX_STORED_API_CONTENT) + "\n… [truncated]" } : m,
      ),
    };
    const rest = this.conversations().filter((c) => c.id !== slim.id);
    await this.ctx.workspaceState.update(STORE_KEY, [slim, ...rest].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CONVERSATIONS));
    await this.ctx.workspaceState.update(CURRENT_KEY, slim.id);
  }

  dispose(): void {
    this.abort?.abort();
    clearTimeout(this.editorTimer);
    this.disposables.forEach((d) => d.dispose());
  }
}

const LANGS: Record<string, string> = {
  ts: "typescript", tsx: "typescriptreact", js: "javascript", jsx: "javascriptreact", py: "python", sh: "shellscript", bash: "shellscript",
  zsh: "shellscript", shell: "shellscript", yml: "yaml", md: "markdown", rb: "ruby", rs: "rust", cs: "csharp", "c#": "csharp",
  "c++": "cpp", kt: "kotlin", golang: "go", html: "html", vue: "vue", dockerfile: "dockerfile", ps1: "powershell",
};

function languageId(lang: string): string {
  const l = lang.toLowerCase();
  return LANGS[l] ?? (l || "plaintext");
}
