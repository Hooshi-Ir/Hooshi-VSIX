import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { ChatMessage, ChatResult, Delta, HooshiError, ToolCall, ToolDefinition, VERSION } from "./api";
import { AuthManager } from "./auth";
import { billingUrl, config } from "./config";
import {
  autoCompactThreshold,
  compactionSplit,
  contextWarning,
  DEFAULT_CONTEXT_WINDOW,
  Effort,
  EFFORT_LABELS,
  EFFORTS,
  estimateMessages,
  estimateTokens,
  contextBudget,
  fitToBudget,
  parseEffort,
  reasoningEffortParam,
} from "./context";
import { DiffManager } from "./diff";
import {
  detectOfficeKind,
  extractOfficeDocument,
  formatUntrustedDocument,
  isBinaryBytes,
  MAX_DOC_BYTES,
  sniffPdf,
  sniffSvg,
  stripLegacyBinaryContext,
} from "./documents";
import { imageDataUrl, isSafeImageDimensions, MAX_IMAGE_BYTES, sniffImage, splitLegacyImages } from "./images";
import { ModelStore, PROVIDER_NAMES, showHooshiError } from "./models";
import { WorkspaceRoot } from "./pathGuard";
import { extractPdfDocument } from "./pdf";
import { agentSystemPrompt, codeBlockFor, fence, relPath, subagentSystemPrompt, systemPrompt } from "./prompts";
import { FromWebview, PERMISSION_MODES, PermissionMode, ToWebview, UiMessage, UiState, UiSubagent, UiToolStep, UiUpdateInfo } from "./protocol";
import { parseArgs } from "./toolCalls";
import { checkLatestRelease, isTrustedDownloadUrl, ReleaseCandidate } from "./updater";
import {
  BridgedImageMeta,
  chunkImagesForVision,
  formatBridgedImagesBlock,
  imageDimensions,
  isBrokenVisionReply,
  needsProactiveVisionBridge,
  pickVisionHelperModels,
  VISION_BRIDGE_SYSTEM_PROMPT,
} from "./visionBridge";
import { AgentResult, AgentSpec, ApprovalRequest, EditReview, isWriteTool, runTool, summarizeArgs, ToolHost, toolDefinitions } from "./tools";

const STORE_KEY = "hooshi.conversations";
const CURRENT_KEY = "hooshi.currentConversation";
const EFFORT_KEY = "hooshi.effort";
const MODE_KEY = "hooshi.permissionMode";
const DISMISSED_UPDATE_KEY = "hooshi.dismissedUpdateVersion";
const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const UPDATE_FOCUS_THROTTLE_MS = 2 * 60 * 1000;
const MAX_CONVERSATIONS = 30;
const MAX_ATTACH_BYTES = 200_000;
const MAX_STORED_API_CONTENT = 120_000;
const KEEP_VERBATIM = 4;
/** the same tool calls this many rounds in a row means the model is stuck, not working */
const LOOP_LIMIT = 6;
/** files named like this are checked for image bytes whatever their size */
const IMAGE_NAME = /\.(png|jpe?g|gif|webp)$/i;
/** maximum pages rendered visually to JPEG for scanned / broken-font PDFs */
const MAX_SCANNED_PDF_PAGES = 10;
/** timeout waiting for webview canvas rendering of a scanned PDF */
const PDF_RENDER_TIMEOUT_MS = 35_000;
/** the API rejects a longer message list (config('hooshi.ide.max_messages') = 600); leave headroom */
const MAX_REQUEST_MESSAGES = 500;
/** in-flight sub-agent requests: the whole batch of 8 runs at once (the server allows far more per account) */
const SUBAGENT_CONCURRENCY = 8;
/** Stop stalled continuations, not long answers that are making progress. */
function stalled(result: ChatResult, previous: string): boolean {
  return !result.content.trim() || previous.endsWith(result.content);
}
const RETRY_TOOL = "The previous output was interrupted. Incomplete tool calls did not run. Retry any unfinished call with shorter arguments; split large edits. Do not repeat completed work.";
const CONTINUE_PROMPT =
  "Your previous response was cut off because it reached the output token limit. Continue exactly from where you left off and finish the response — do not repeat what you already wrote and do not start over. If you were inside a code fence or a table, start a new fence or table header first.";

/** tool names in the agents list (the chat has its own labels) */
const TOOL_NAMES_FA: Record<string, string> = {
  list_files: "فهرست فایل‌ها",
  read_file: "خواندن",
  search: "جستجو",
  edit_file: "ویرایش",
  write_file: "نوشتن",
  run_command: "اجرای فرمان",
  get_diagnostics: "خطاها",
};
export const PANEL_VIEW_TYPE = "hooshi.chatPanel";

interface StoredMessage extends UiMessage {
  /** typed while the agent was working: sent as soon as the current run ends */
  queued?: boolean;
  /** what was actually sent to the model (text + attached context) */
  apiContent?: string;
  /** uri strings of the images attached to this user message (sent as data: URLs, never as text) */
  images?: string[];
  /** cached multimodal visual inspection for CLI-relayed models whose upstream replaces raw images with `[Attached Image]` */
  imageSummary?: string;
  /** agent round: tool calls the model made and their results (by call id) */
  toolCalls?: ToolCall[];
  toolResults?: Record<string, string>;
}

interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: StoredMessage[];
  /** agent edits are applied without a diff review in this chat */
  autoAccept?: boolean;
}

/**
 * Conversations stored before images/PDFs were handled properly carry raw PNG or `%PDF-` bytes as text in `apiContent`.
 * Repair them once: raw PNG bytes become image URIs and raw `%PDF-` dumps are stripped so bloated chats recover.
 */
function migrateImages(c: Conversation, pasted: string): Conversation {
  let changed = false;
  const messages = c.messages.map((m) => {
    const split = splitLegacyImages(m, (p) => (fs.existsSync(p) ? p : fs.existsSync(`${pasted}/${path.basename(p)}`) ? `${pasted}/${path.basename(p)}` : undefined));
    if (split) {
      changed = true;
      return { ...m, apiContent: split.apiContent, images: split.images.map((f) => vscode.Uri.file(f).toString()) };
    }
    const stripped = stripLegacyBinaryContext(m.apiContent, m.content);
    if (stripped && stripped !== m.apiContent) {
      changed = true;
      return { ...m, apiContent: stripped };
    }
    return m;
  });
  return changed ? { ...c, messages } : c;
}

function attachmentKind(uri: vscode.Uri): "image" | "pdf" | "docx" | "xlsx" | "pptx" | "file" {
  const name = (uri.path || uri.fsPath).toLowerCase();
  if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(name)) return "image";
  if (/\.pdf$/i.test(name)) return "pdf";
  if (/\.docx$/i.test(name)) return "docx";
  if (/\.xlsx$/i.test(name)) return "xlsx";
  if (/\.pptx$/i.test(name)) return "pptx";
  return "file";
}

/**
 * Stored image references are URIs (`file:///…`, `vscode-userdata:/…`, `vscode-remote://…`);
 * very old ones are bare absolute paths (`/home/…` or `C:\…`).
 * Schemes with empty authority (such as `vscode-userdata:/home/…`) have a single slash `:/`, not `://`!
 */
export function imageUri(ref: string): vscode.Uri {
  return /^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(ref) ? vscode.Uri.parse(ref) : vscode.Uri.file(ref);
}

/** One agent run: its abort handle and the conversation it belongs to. */
interface Run {
  controller: AbortController;
  conversation: Conversation;
  startedAt: number;
  steps: number;
  /** blocked on an approval the user has not given yet */
  waiting?: boolean;
}

/** One rendered copy of the chat UI (sidebar view or editor panel). */
interface Host {
  webview: vscode.Webview;
  ready: boolean;
  kind: "view" | "panel";
}

const fa = (n: number, digits = 0) => n.toLocaleString("fa-IR", { maximumFractionDigits: digits });
/** Toman cost from the API wallet; small amounts keep two decimals. */
const formatCost = (cost: number, currency?: string) => `${fa(cost, cost < 10 ? 2 : 0)} ${currency === "IRT" || !currency ? "تومان" : currency}`;
const HOOSHI_KEY_RE = /hk-[A-Za-z0-9_-]{16,}/g;

/**
 * The single conversation controller. The sidebar view and the editor-tab panel are just two renderings
 * of the same state; every change is broadcast to all attached webviews.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.WebviewPanelSerializer, vscode.Disposable {
  static readonly viewId = "hooshi.chat";
  private readonly hosts = new Set<Host>();
  private view?: vscode.WebviewView;
  private panel?: vscode.WebviewPanel;
  private queue: ToWebview[] = [];
  private conversation: Conversation;
  /** the agent run of each conversation, by conversation id (several may be in flight at once) */
  private readonly runs = new Map<string, Run>();
  /** messages typed while the visible chat was busy, by conversation id */
  private queued = new Map<string, { text: string; opts: { apiText?: string; contextLabels?: string[]; skipEditor?: boolean } }[]>();
  /** what the visible chat is doing right now (the run of a conversation that is not visible became a background task) */
  private get abort(): AbortController | undefined {
    return this.runs.get(this.conversation.id)?.controller;
  }
  private compacting = false;
  private attachments: vscode.Uri[] = [];
  /** image uri → data: URL, read once per session so history is built synchronously */
  private readonly imageUrls = new Map<string, string>();
  private includeEditor = config.includeActiveFile();
  private lastEditor?: vscode.TextEditor;
  private signedIn = false;
  private readonly disposables: vscode.Disposable[] = [];
  private editorTimer?: NodeJS.Timeout;
  private stateTimer?: NodeJS.Timeout;
  private updateTimer?: NodeJS.Timeout;
  private updateStartupTimer?: NodeJS.Timeout;
  private availableUpdate?: ReleaseCandidate;
  private updateSnoozed = false;
  private updateInstalling = false;
  private updateNotifiedInHost = false;
  private updateChecking?: Promise<void>;
  private lastUpdateCheckAt = 0;
  private readonly imageDims = new Map<string, { width: number; height: number }>();
  private readonly docCache = new Map<string, { ok: boolean; kind: string; text?: string; pages?: number; extractedPages?: string; truncated?: boolean; needsVisualFallback?: boolean; error?: string }>();
  private readonly imageInspectionCache = new Map<string, string>();
  private readonly pdfRenderWaiters = new Map<string, { resolve: (r: { pages: { page: number; dataUrl: string }[]; error?: string }) => void; timer: NodeJS.Timeout }>();
  private readonly imageNormalizeWaiters = new Map<string, { resolve: (dataUrl: string | undefined) => void; timer: NodeJS.Timeout }>();
  private readonly bridgedProviders = new Set<string>(["anthropic"]);
  private readonly updateEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeUpdate = this.updateEmitter.event;
  /** pending approvals of tool steps, by step id */
  private readonly approvals = new Map<string, { kind: "edit" | "command" | "secret"; settle: (d: "accept" | "reject" | "always") => void }>();
  private session = { cost: 0, currency: "", requests: 0 };

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly auth: AuthManager,
    private readonly models: ModelStore,
    private readonly diff: DiffManager,
    private readonly log: vscode.OutputChannel,
  ) {
    this.migrateStored();
    const id = ctx.workspaceState.get<string>(CURRENT_KEY);
    this.conversation = this.conversations().find((c) => c.id === id) ?? this.blank();
    this.lastEditor = vscode.window.activeTextEditor;
    this.updateStartupTimer = setTimeout(() => void this.checkForUpdates(false), 3500);
    this.updateTimer = setInterval(() => void this.checkForUpdates(false), UPDATE_CHECK_INTERVAL_MS);
    this.disposables.push(
      this.updateEmitter,
      vscode.window.onDidChangeActiveTextEditor((e) => {
        if (e && e.document.uri.scheme !== "hooshi-proposed") this.lastEditor = e;
        this.postEditor();
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor === this.lastEditor) this.postEditor();
      }),
      auth.onDidChange(() => void this.pushState()),
      models.onDidChange(() => void this.pushState()),
      vscode.workspace.onDidGrantWorkspaceTrust(() => void this.pushState()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.pushState()),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("hooshi") && void this.pushState()),
      ...(typeof vscode.window.onDidChangeWindowState === "function"
        ? [vscode.window.onDidChangeWindowState((s) => s.focused && this.maybeCheckForUpdates())]
        : []),
    );
  }

  // ------------------------------------------------------------------ webviews

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const host = this.attach(view.webview, "view");
    view.onDidChangeVisibility?.(() => {
      if (view.visible) this.maybeCheckForUpdates();
    });
    view.onDidDispose(() => {
      this.hosts.delete(host);
      if (this.view === view) this.view = undefined;
    });
  }

  /** Restore the editor-tab chat after a window reload. */
  async deserializeWebviewPanel(panel: vscode.WebviewPanel): Promise<void> {
    this.adoptPanel(panel);
  }

  /** Open (or reveal) the chat as an editor tab beside the current editor. */
  openInEditor(): void {
    if (this.panel) {
      this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.Beside);
      return;
    }
    const panel = vscode.window.createWebviewPanel(PANEL_VIEW_TYPE, "هوشی", { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, { enableScripts: true, retainContextWhenHidden: true });
    this.adoptPanel(panel);
  }

  private adoptPanel(panel: vscode.WebviewPanel): void {
    this.panel?.dispose();
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(this.ctx.extensionUri, "media", "icon.png");
    const host = this.attach(panel.webview, "panel");
    panel.onDidChangeViewState?.((e) => {
      if (e.webviewPanel.visible) this.maybeCheckForUpdates();
    });
    panel.onDidDispose(() => {
      this.hosts.delete(host);
      if (this.panel === panel) this.panel = undefined;
    });
  }

  private attach(webview: vscode.Webview, kind: Host["kind"]): Host {
    const host: Host = { webview, ready: false, kind };
    this.hosts.add(host);
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, "dist");
    webview.options = { enableScripts: true, localResourceRoots: [media, vscode.Uri.joinPath(this.ctx.extensionUri, "media")] };
    const nonce = crypto.randomBytes(16).toString("base64");
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, "webview.js"));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, "webview.css"));
    const mediaDir = vscode.Uri.joinPath(this.ctx.extensionUri, "media");
    const logo = webview.asWebviewUri(vscode.Uri.joinPath(mediaDir, "logo.webp"));
    const mascotCode = webview.asWebviewUri(vscode.Uri.joinPath(mediaDir, "mascot-code.webp"));
    const mascotAgent = webview.asWebviewUri(vscode.Uri.joinPath(mediaDir, "mascot-agent.webp"));
    const avatar = webview.asWebviewUri(vscode.Uri.joinPath(mediaDir, "avatar.webp"));
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${webview.cspSource} https: data:`,
      `font-src ${webview.cspSource}`,
    ].join("; ");
    webview.html = `<!doctype html>
<html lang="fa">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}">
<title>هوشی</title>
</head>
<body class="${kind}" data-logo="${logo}" data-mascot-code="${mascotCode}" data-mascot-agent="${mascotAgent}" data-avatar="${avatar}">
<div id="app"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
    webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(m, host), undefined, this.disposables);
    return host;
  }

  private readyHosts(): Host[] {
    return [...this.hosts].filter((h) => h.ready);
  }

  private post(msg: ToWebview): void {
    const hosts = this.readyHosts();
    for (const h of hosts) void h.webview.postMessage(msg);
    if (!hosts.length && (msg.type === "prefill" || msg.type === "showHistory" || msg.type === "showUsage")) this.queue.push(msg);
  }

  private async state(): Promise<UiState> {
    this.signedIn = await this.auth.isSignedIn();
    await this.warmImages(this.conversation);
    const info = this.models.currentInfo();
    const agent = this.agentStatus();
    const window = this.usableContext();
    const used = this.estimateContext(agent.enabled);
    return {
      signedIn: this.signedIn,
      mode: this.auth.mode,
      userName: this.auth.userName,
      models: this.models.models.map((m) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
        providerName: PROVIDER_NAMES[m.provider] ?? m.provider,
        allowed: m.allowed,
        hint: m.hint,
        contextWindow: m.contextWindow,
        tools: m.capabilities.includes("tools"),
        reasoning: m.capabilities.includes("reasoning"),
      })),
      model: this.models.current,
      account: this.models.account?.label,
      accountDetail: this.models.account?.detail ?? this.models.accountError,
      lowBalance: this.models.account?.low,
      conversationId: this.conversation.id,
      messages: this.conversation.messages.map(({ apiContent: _a, toolCalls: _c, toolResults: _r, imageSummary: _s, images, ...m }) => ({
        ...m,
        ...(images?.length ? { pictures: images.map((u) => this.imageData(u)).filter((u): u is string => !!u) } : {}),
      })),
      busy: !!this.abort,
      attachments: this.attachments.map((u) => ({ label: u.path.split("/").pop() ?? u.path, path: relPath(u), kind: attachmentKind(u) })),
      includeEditor: this.includeEditor,
      editorLabel: this.editorLabel(),
      history: this.conversations()
        .filter((c) => c.messages.length)
        .map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt })),
      effort: this.effort,
      showEffort: !!info?.capabilities.includes("reasoning"),
      showReasoning: config.showReasoning(),
      agent: { ...agent, trusted: vscode.workspace.isTrusted },
      permissionMode: this.permissionMode,
      context: { used, window, level: contextWarning(used, window) },
      session: this.sessionLabel(),
      compacting: this.compacting,
      agents: this.conversation.messages
        .flatMap((m) => m.steps ?? [])
        .filter((st) => st.agents?.length)
        .flatMap((st) => st.agents!),
      tasks: [...this.runs.values()]
        .filter((r) => r.conversation.id !== this.conversation.id)
        .map((r) => ({ conversationId: r.conversation.id, title: r.conversation.title, startedAt: r.startedAt, steps: r.steps, waiting: r.waiting })),
      update: this.uiUpdateInfo(),
    };
  }

  private async pushState(): Promise<void> {
    const hosts = this.readyHosts();
    if (!hosts.length) return;
    const msg: ToWebview = { type: "state", state: await this.state() };
    for (const h of hosts) void h.webview.postMessage(msg);
  }

  /** coalesce bursts of updates (tool steps) into one render */
  private schedulePush(): void {
    clearTimeout(this.stateTimer);
    this.stateTimer = setTimeout(() => void this.pushState(), 30);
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
    if (this.panel) {
      this.panel.reveal(undefined, false);
      return;
    }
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

  /** Screenshots / files pasted or dropped into the composer: saved under the extension's storage, then attached. */
  private async attachPasted(files: { name: string; mime: string; data: string }[]): Promise<void> {
    const dir = vscode.Uri.joinPath(this.ctx.globalStorageUri, "pasted");
    await vscode.workspace.fs.createDirectory(dir);
    const uris: vscode.Uri[] = [];
    for (const f of files.slice(0, 10)) {
      const buf = Buffer.from(f.data, "base64");
      if (sniffSvg(f.name || "", buf) || /^image\/svg/i.test(f.mime || "")) {
        this.notifyAttachWarning("فایل SVG به دلایل امنیتی پذیرفته نمی‌شود.");
        continue;
      }
      if (buf.length > MAX_DOC_BYTES) {
        this.notifyAttachWarning(`حجم فایل «${f.name || "پیوست"}» بیشتر از سقف مجاز (${fa(Math.round(MAX_DOC_BYTES / (1024 * 1024)))} مگابایت) است.`);
        continue;
      }
      const name = `${Date.now().toString(36)}-${(f.name || "file").replace(/[^\w.\-]+/g, "_").slice(-80)}`;
      const uri = vscode.Uri.joinPath(dir, name);
      await vscode.workspace.fs.writeFile(uri, buf);
      uris.push(uri);
    }
    if (uris.length) await this.attachUris(uris);
  }

  /** Files dragged from VS Code Explorer (`text/uri-list`): strictly validate scheme and regular file status. */
  private async attachDroppedUris(rawUris: string[]): Promise<void> {
    const accepted: vscode.Uri[] = [];
    for (const raw of rawUris.slice(0, 10)) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      let uri: vscode.Uri;
      try {
        uri = /^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(trimmed) ? vscode.Uri.parse(trimmed) : vscode.Uri.file(trimmed);
      } catch {
        continue;
      }
      // Security: ONLY allow local/workspace file schemes — never http/https/command/javascript
      if (uri.scheme !== "file" && uri.scheme !== "vscode-remote") continue;
      try {
        const st = await vscode.workspace.fs.stat(uri);
        if ((st.type & vscode.FileType.File) !== 0) accepted.push(uri);
      } catch {
        /* missing or unreadable */
      }
    }
    if (accepted.length) await this.attachUris(accepted);
  }

  private notifyAttachWarning(text: string): void {
    this.post({ type: "toast", level: "warn", text });
    void vscode.window.setStatusBarMessage(`$(warning) هوشی: ${text}`, 7000);
  }

  /** Ask an open Chromium webview to safely render a scanned PDF's pages to compressed JPEG images. */
  private async renderPdfInWebview(name: string, bytes: Uint8Array, maxPages = MAX_SCANNED_PDF_PAGES): Promise<{ page: number; dataUrl: string }[]> {
    const host = this.readyHosts()[0];
    if (!host) return [];
    const requestId = crypto.randomUUID();
    const data = Buffer.from(bytes).toString("base64");
    const statusDisp = vscode.window?.setStatusBarMessage?.(`$(file-pdf) هوشی: در حال آماده‌سازی تصویری صفحات «${name}»…`);
    try {
      const res = await new Promise<{ pages: { page: number; dataUrl: string }[]; error?: string }>((resolve) => {
        const timer = setTimeout(() => {
          this.pdfRenderWaiters.delete(requestId);
          resolve({ pages: [], error: "timeout" });
        }, PDF_RENDER_TIMEOUT_MS);
        this.pdfRenderWaiters.set(requestId, { resolve, timer });
        void host.webview.postMessage({ type: "renderPdf", requestId, name, data, maxPages } satisfies ToWebview);
      });
      if (res.error) this.log.appendLine(`[pdf] webview render warning for ${name}: ${res.error}`);
      return res.pages.filter((p) => typeof p.dataUrl === "string" && p.dataUrl.startsWith("data:image/"));
    } finally {
      statusDisp?.dispose();
    }
  }

  /** Ask an open Chromium webview to downscale/re-encode oversized (>1.4MB) or BMP/TIFF/AVIF images from disk. */
  private async normalizeImageInWebview(name: string, bytes: Uint8Array): Promise<string | undefined> {
    const host = this.readyHosts()[0];
    if (!host) return undefined;
    const ext = (name.split(".").pop() ?? "").toLowerCase();
    const mime =
      ext === "png" ? "image/png" :
      ext === "jpg" || ext === "jpeg" ? "image/jpeg" :
      ext === "webp" ? "image/webp" :
      ext === "gif" ? "image/gif" :
      ext === "bmp" ? "image/bmp" :
      ext === "avif" ? "image/avif" :
      ext === "tif" || ext === "tiff" ? "image/tiff" :
      "application/octet-stream";
    const requestId = crypto.randomUUID();
    const data = Buffer.from(bytes).toString("base64");
    return new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.imageNormalizeWaiters.delete(requestId);
        resolve(undefined);
      }, 15_000);
      this.imageNormalizeWaiters.set(requestId, { resolve, timer });
      void host.webview.postMessage({ type: "normalizeImage", requestId, name, mime, data } satisfies ToWebview);
    });
  }

  /** Show a conversation (from the task bar or an approval notification) without stopping its run. */
  async openConversation(id: string): Promise<void> {
    const c = this.conversations().find((x) => x.id === id) ?? (this.conversation.id === id ? this.conversation : undefined);
    if (!c) return;
    await this.reveal();
    this.conversation = c;
    await this.ctx.workspaceState.update(CURRENT_KEY, c.id);
    await this.pushState();
  }

  async newChat(): Promise<void> {
    // the running agent keeps working on the old conversation in the background (see the task bar)
    this.conversation = this.blank();
    this.attachments = [];
    await this.ctx.workspaceState.update(CURRENT_KEY, this.conversation.id);
    await this.pushState();
  }

  async showHistory(): Promise<void> {
    await this.reveal();
    this.post({ type: "showHistory" });
  }

  async showUsage(): Promise<void> {
    await this.reveal();
    this.post({ type: "showUsage" });
    await this.loadUsage();
  }

  private waitReady(): Promise<void> {
    if (this.readyHosts().length) return Promise.resolve();
    return new Promise((resolve) => {
      const started = Date.now();
      const t = setInterval(() => {
        if (this.readyHosts().length || Date.now() - started > 10_000) {
          clearInterval(t);
          resolve();
        }
      }, 50);
    });
  }

  // ------------------------------------------------------------------ messages from webview

  private async onMessage(m: FromWebview, host: Host): Promise<void> {
    switch (m.type) {
      case "ready":
        host.ready = true;
        void host.webview.postMessage({ type: "state", state: await this.state() } satisfies ToWebview);
        for (const q of this.queue.splice(0)) void host.webview.postMessage(q);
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
          void vscode.window.showWarningMessage(`«${info.name}» در حال حاضر در دسترس نیست؛ مدل دیگری انتخاب کنید.`);
          await this.pushState();
          return;
        }
        return this.models.setCurrent(m.id);
      }
      case "pickModel":
        return this.models.selectInteractive();
      case "signIn":
        await this.auth.signInWithAccount();
        return this.models.refresh();
      case "useApiKey":
        await this.auth.signInWithApiKey();
        return this.models.refresh();
      case "openBilling":
        void vscode.env.openExternal(vscode.Uri.parse(billingUrl(this.auth.mode)));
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
        // its run (if any) keeps going in the background; the task bar shows it
        this.conversation = c;
        await this.ctx.workspaceState.update(CURRENT_KEY, c.id);
        return this.pushState();
      }
      case "deleteConversation": {
        this.runs.get(m.id)?.controller.abort();
        await this.ctx.workspaceState.update(STORE_KEY, this.conversations().filter((c) => c.id !== m.id));
        if (this.conversation.id === m.id) return this.newChat();
        return this.pushState();
      }
      case "setEffort":
        return this.setEffort(m.effort);
      case "approve":
        this.approvals.get(m.id)?.settle(m.decision);
        return;
      case "agentFix":
        if (m.fix === "openFolder") return void vscode.commands.executeCommand("workbench.action.files.openFolder");
        if (m.fix === "pickModel") return void vscode.commands.executeCommand("hooshi.selectModel");
        await vscode.workspace.getConfiguration("hooshi").update("agent.enabled", true, vscode.ConfigurationTarget.Global);
        return this.pushState();
      case "setPermissionMode":
        return this.setPermissionMode(m.mode);
      case "executePlan":
        await this.setPermissionMode(m.mode === "plan" ? "acceptEdits" : m.mode);
        if (this.permissionMode === "plan") return; // the auto-mode warning was declined
        return this.send("طرح بالا را اجرا کن.", { skipEditor: true });
      case "pasteFiles":
        return this.attachPasted(m.files);
      case "attachUris":
        return this.attachDroppedUris(m.uris);
      case "pdfRendered": {
        const w = this.pdfRenderWaiters.get(m.requestId);
        if (w) {
          clearTimeout(w.timer);
          this.pdfRenderWaiters.delete(m.requestId);
          w.resolve({ pages: m.pages ?? [], error: m.error });
        }
        return;
      }
      case "imageNormalized": {
        const w = this.imageNormalizeWaiters.get(m.requestId);
        if (w) {
          clearTimeout(w.timer);
          this.imageNormalizeWaiters.delete(m.requestId);
          w.resolve(typeof m.dataUrl === "string" && m.dataUrl.startsWith("data:image/") ? m.dataUrl : undefined);
        }
        return;
      }
      case "fileRejected":
        this.notifyAttachWarning(m.reason);
        return;
      case "attachFromDisk": {
        const picked = await vscode.window.showOpenDialog({ canSelectMany: true, title: "پیوست فایل به گفتگو" });
        if (picked) await this.attachUris(picked);
        return;
      }
      case "compact":
        return this.compactCommand(m.focus);
      case "slash":
        return this.slash(m.name, m.arg);
      case "loadUsage":
        return this.loadUsage(m.days);
      case "openInEditor":
        return this.openInEditor();
      case "updateNow":
        return this.installUpdate();
      case "snoozeUpdate":
        this.updateSnoozed = true;
        return this.pushState();
      case "dismissUpdate":
        await this.dismissUpdateVersion(m.version);
        return;
      case "openUpdateDialog":
        this.updateSnoozed = false;
        return this.pushState();
    }
  }

  private async slash(name: string, arg: string): Promise<void> {
    switch (name) {
      case "compact":
        return this.compactCommand(arg || undefined);
      case "clear":
        return this.newChat();
      case "model": {
        const q = arg.trim().toLowerCase();
        if (q) {
          const hit = this.models.models.find((x) => x.id.toLowerCase() === q) ?? this.models.models.find((x) => x.allowed && (x.id.toLowerCase().includes(q) || x.name.toLowerCase().includes(q)));
          if (hit?.allowed) return this.models.setCurrent(hit.id);
          void vscode.window.showWarningMessage(`مدلی با «${arg}» پیدا نشد.`);
        }
        return this.models.selectInteractive();
      }
      case "effort": {
        const e = parseEffort(arg);
        if (e) return this.setEffort(e);
        const pick = await vscode.window.showQuickPick(
          EFFORTS.map((x) => ({ label: `${x === this.effort ? "$(check) " : ""}${EFFORT_LABELS[x]}`, description: x, effort: x })),
          { title: "میزان فکر کردن مدل (Effort)" },
        );
        if (pick) return this.setEffort(pick.effort);
        return;
      }
      case "usage":
        return this.showUsage();
      case "history":
        return this.post({ type: "showHistory" });
      case "attach":
        return this.pickFiles();
      case "mode": {
        const q = arg.trim().toLowerCase();
        const hit = PERMISSION_MODES.find((x) => x.id.toLowerCase() === q || x.label === arg.trim());
        if (hit) return this.setPermissionMode(hit.id);
        const pick = await vscode.window.showQuickPick(
          PERMISSION_MODES.map((x) => ({ label: `${x.id === this.permissionMode ? "$(check) " : ""}${x.label}`, description: x.id, detail: x.description, mode: x.id })),
          { title: "حالت کار هوشی" },
        );
        if (pick) return this.setPermissionMode(pick.mode);
        return;
      }
    }
  }

  get permissionMode(): PermissionMode {
    const m = this.ctx.globalState.get<PermissionMode>(MODE_KEY);
    return m && PERMISSION_MODES.some((x) => x.id === m) ? m : "manual";
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    // auto runs every command unasked: the one and only warning is given when it is switched on
    if (mode === "auto" && this.permissionMode !== "auto") {
      const ok = "روشن کردن حالت خودکار";
      const pick = await vscode.window.showWarningMessage(
        "در حالت خودکار، هوشی همهٔ فرمان‌ها (از جمله حذف فایل، git push، ssh و curl) و همهٔ ویرایش‌ها را بدون پرسیدن اجرا می‌کند. فقط در پروژه‌ای که به آن اطمینان دارید روشن کنید.",
        { modal: true },
        ok,
      );
      if (pick !== ok) return this.pushState();
    }
    await this.ctx.globalState.update(MODE_KEY, mode);
    // edits already waiting for review are accepted when switching to a mode that edits on its own
    if (mode === "acceptEdits" || mode === "auto") for (const a of [...this.approvals.values()]) if (a.kind === "edit") a.settle("accept");
    await this.pushState();
  }

  /** write tools are offered only in a trusted workspace and outside plan mode */
  private writeAllowed(): boolean {
    return vscode.workspace.isTrusted && this.permissionMode !== "plan";
  }

  // ------------------------------------------------------------------ settings-ish state

  get effort(): Effort {
    const e = this.ctx.globalState.get<Effort>(EFFORT_KEY);
    return e && EFFORTS.includes(e) ? e : "auto";
  }

  async setEffort(e: Effort): Promise<void> {
    await this.ctx.globalState.update(EFFORT_KEY, e);
    await this.pushState();
  }

  private roots(): WorkspaceRoot[] {
    const open = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => ({ name: f.name, fsPath: f.uri.fsPath }));
    return open.length ? open : [ChatViewProvider.scratchRoot()];
  }

  /** No folder open (empty window): the agent still works, in ~/Hooshi — like a terminal opened in a fresh directory. */
  static scratchRoot(): WorkspaceRoot {
    return { name: "Hooshi", fsPath: path.join(os.homedir(), "Hooshi") };
  }

  /** roots for a tool run; the scratch folder is created only when the agent actually uses it */
  private toolRoots(): WorkspaceRoot[] {
    const roots = this.roots();
    if (this.noFolderOpen) {
      try {
        fs.mkdirSync(roots[0].fsPath, { recursive: true });
      } catch {
        /* the tool reports the missing folder */
      }
    }
    return roots;
  }

  private get noFolderOpen(): boolean {
    return !(vscode.workspace.workspaceFolders ?? []).some((f) => f.uri.scheme === "file");
  }

  private agentStatus(): { enabled: boolean; reason?: string; fix?: "openFolder" | "enableAgent" | "pickModel" } {
    if (!config.agent.enabled()) return { enabled: false, reason: "حالت عامل در تنظیمات خاموش است.", fix: "enableAgent" };
    const info = this.models.currentInfo();
    if (info && !info.capabilities.includes("tools")) return { enabled: false, reason: `«${info.name}» از ابزارها پشتیبانی نمی‌کند؛ مدل دیگری انتخاب کنید.`, fix: "pickModel" };
    return { enabled: true };
  }

  private sessionLabel(): string | undefined {
    const s = this.session;
    if (!s.requests) return undefined;
    if (s.cost) return `این نشست: ${formatCost(s.cost, s.currency)}`;
    return `این نشست: ${fa(s.requests)} درخواست`;
  }

  private addCost(meta: ChatResult["meta"]): void {
    this.session.requests++;
    if (meta?.cost != null) {
      this.session.cost += meta.cost;
      this.session.currency = meta.currency ?? this.session.currency;
    }
    this.models.updateFromMeta(meta);
  }

  // ------------------------------------------------------------------ chat

  private async send(text: string, opts: { apiText?: string; contextLabels?: string[]; skipEditor?: boolean } = {}): Promise<void> {
    text = text.trim();
    // Allow sending when the user attached a file/image without typing text
    if (!text && this.attachments.length > 0) {
      text = "محتوای فایل یا تصویر پیوست‌شده را بررسی کن.";
    }
    // one run per conversation: a message sent while the agent is working joins the conversation once the
    // current step finishes (holdMessage/drainQueue) instead of being silently dropped
    if (!text) return;
    if (this.abort) return this.holdMessage(text, opts);
    if (!(await this.auth.isSignedIn())) {
      void vscode.window.showWarningMessage("برای گفتگو ابتدا وارد هوشی شوید.");
      return;
    }
    const { block, labels, images } = await this.collectContext(opts.skipEditor);
    const apiBody = opts.apiText ?? text;
    const user: StoredMessage = {
      role: "user",
      content: text,
      context: [...(opts.contextLabels ?? []), ...labels],
      apiContent: block ? `<context>\n${block}\n</context>\n\n${apiBody}` : apiBody,
      ...(images.length ? { images } : {}),
    };
    this.attachments = [];
    this.conversation.messages.push(user);
    if (this.conversation.messages.filter((m) => m.role === "user" && !m.kind).length === 1 && this.conversation.title === "گفتگوی جدید") {
      this.conversation.title = text.replace(/\s+/g, " ").slice(0, 60);
    }
    await this.run();
  }

  /** Hold a message typed while the agent is running; the run drains the queue when it ends. */
  private async holdMessage(text: string, opts: { apiText?: string; contextLabels?: string[]; skipEditor?: boolean }): Promise<void> {
    const q = this.queued.get(this.conversation.id) ?? [];
    q.push({ text, opts });
    this.queued.set(this.conversation.id, q);
    // show it immediately in the transcript so nothing typed is invisible
    const pending: StoredMessage = { role: "user", content: text, context: opts.contextLabels, queued: true };
    this.conversation.messages.push(pending);
    await this.pushState();
  }

  private async retry(): Promise<void> {
    if (this.abort) return;
    const msgs = this.conversation.messages;
    // drop the failed reply (and only that: earlier completed agent rounds stay)
    if (msgs.at(-1)?.role === "assistant" && (msgs.at(-1)?.error || !msgs.at(-1)?.toolCalls)) msgs.pop();
    if (!msgs.length) return;
    await this.run();
  }

  /** data: URL of an image from the session cache (filled by warmImages); bounded. */
  private imageData(url: string): string | undefined {
    return this.imageUrls.get(url);
  }

  private rememberImage(url: string, data: string): void {
    if (this.imageUrls.size >= 40) this.imageUrls.delete(this.imageUrls.keys().next().value as string);
    this.imageUrls.set(url, data);
  }

  /** Read every image of the conversation into the cache (any scheme: file:, vscode-userdata:, vscode-remote:, …). */
  private async warmImages(conv: Conversation = this.conversation): Promise<void> {
    for (const m of conv.messages) {
      for (const url of m.images ?? []) {
        if (this.imageUrls.has(url)) continue;
        try {
          const bytes = await this.readImageBytes(url);
          const dims = bytes ? imageDimensions(bytes) : undefined;
          const data = bytes && isSafeImageDimensions(dims) ? imageDataUrl(bytes) : undefined;
          if (data && bytes) {
            this.rememberImage(url, data);
            if (dims) this.imageDims?.set(url, dims);
          }
        } catch {
          /* deleted since: imagesFor tells the model so */
        }
      }
    }
  }

  private async readImageBytes(ref: string): Promise<Uint8Array | undefined> {
    const uri = imageUri(ref);
    try {
      return await vscode.workspace.fs.readFile(uri);
    } catch {
      const localPath = uri.fsPath || uri.path;
      if (localPath && fs.existsSync(localPath)) {
        return await fs.promises.readFile(localPath);
      }
      return undefined;
    }
  }

  private localImagePath(ref: string): string | undefined {
    const uri = imageUri(ref);
    const p = uri.fsPath || uri.path;
    return p && fs.existsSync(p) ? p : undefined;
  }

  /**
   * For CLI-relayed models (`anthropic/*`, or reactively any model that saw `[Attached Image]`), inspect recent
   * attached screenshots once via an allowed native multimodal model (`gemini/*` → `openai/*`) and cache the
   * structured visual transcription on `m.imageSummary`.
   */
  private async ensureImageSummaries(
    conv: Conversation,
    model: string,
    mode: "account" | "apikey",
    signal: AbortSignal,
    forceBridge = false,
    excludeProvider?: string,
  ): Promise<boolean> {
    const provider = this.models.currentInfo()?.provider ?? (model || "").split("/")[0];
    if (!forceBridge && !this.bridgedProviders?.has(provider) && !needsProactiveVisionBridge(model || "")) return false;

    const recentIndexes = conv.messages
      .map((m, idx) => (m.role === "user" && !m.queued && m.images?.length ? idx : -1))
      .filter((idx) => idx >= 0)
      .slice(-3);

    const targets = recentIndexes.map((i) => conv.messages[i]).filter((m) => !m.imageSummary);
    if (!targets.length) return true;

    if (!this.models.models.length) {
      await this.models.refresh().catch(() => undefined);
    }
    const helpers = pickVisionHelperModels(this.models.models, model, excludeProvider);
    let changed = false;

    for (const m of targets) {
      if (signal.aborted) break;
      const items = (m.images ?? [])
        .map((ref) => ({
          ref,
          name: path.basename(imageUri(ref).path || ref),
          localPath: this.localImagePath(ref),
          dims: this.imageDims?.get(ref),
          dataUrl: this.imageData(ref) ?? "",
        }))
        .filter((x) => !!x.dataUrl);
      if (!items.length) continue;

      const metas: BridgedImageMeta[] = items.map(({ name, localPath, dims }) => ({ name, localPath, dims }));
      let analysis: string | undefined;

      if (helpers.length) {
        const statusDisp = vscode.window?.setStatusBarMessage?.(`$(eye) هوشی: در حال تحلیل ${fa(items.length)} تصویر پیوست‌شده…`);
        try {
          const batches = chunkImagesForVision(items);
          for (const helper of helpers) {
            if (signal.aborted) break;
            try {
              const parts: string[] = [];
              let offset = 0;
              let broken = false;
              for (const batch of batches) {
                const batchLabels = batch.map((b, idx) => `Image ${offset + idx + 1} (${b.name})`).join(", ");
                const promptText = [
                  `Attached in this batch: ${batchLabels}.`,
                  `User's message / question: ${m.content || "Inspect all attached screenshots thoroughly."}`,
                  `Transcribe every visible text, UI state, table row, URL, container/service status, log line, and warning/error in each image.`,
                ].join("\n");
                let text = "";
                const res = await this.auth.client.chatStream(
                  mode,
                  {
                    model: helper.id,
                    messages: [
                      { role: "system", content: VISION_BRIDGE_SYSTEM_PROMPT },
                      { role: "user", content: promptText, images: batch.map((b) => b.dataUrl) },
                    ],
                    maxTokens: 4096,
                    temperature: 0.1,
                    reasoningEffort: helper.capabilities.includes("reasoning") ? "low" : undefined,
                    signal,
                  },
                  (d) => {
                    if (d.content) text += d.content;
                  },
                );
                this.addCost(res.meta);
                const finalOut = (res.content || text).trim();
                if (isBrokenVisionReply(finalOut)) {
                  broken = true;
                  this.log.appendLine(`[vision-bridge] helper ${helper.id} could not view raw image bytes; trying next helper`);
                  break;
                }
                parts.push(finalOut);
                offset += batch.length;
              }
              if (!broken && parts.length) {
                analysis = parts.join("\n\n---\n\n");
                this.log.appendLine(`[vision-bridge] inspected ${items.length} image(s) via ${helper.id} (${analysis.length} chars)`);
                break;
              }
            } catch (err) {
              if ((err as Error).name === "AbortError" || signal.aborted) throw err;
              this.log.appendLine(`[vision-bridge] helper ${helper.id} failed: ${(err as Error).message}`);
            }
          }
        } finally {
          statusDisp?.dispose();
        }
      }

      if (analysis && analysis.trim()) {
        m.imageSummary = formatBridgedImagesBlock(metas, analysis);
        changed = true;
      }
    }

    if (changed) await this.save(conv);
    return changed;
  }

  /**
   * data: URLs of a user message's images for a vision model; for non-vision models a note replaces them.
   * `keepBytes`: older image turns (>3 image turns back) send a lightweight placeholder instead of re-uploading
   * megabytes of stale base64 PNGs on every subsequent tool step.
   */
  private imagesFor(m: StoredMessage, keepBytes = true, preferBridged = false): { images?: string[]; content?: string } {
    if (!m.images?.length) return {};
    const names = m.images.map((u) => path.basename(imageUri(u).path || u)).join(", ");
    if (!keepBytes) {
      return { content: m.imageSummary ? `${m.apiContent ?? m.content}\n\n${m.imageSummary}` : `${m.apiContent ?? m.content}\n\n[Earlier attached image(s): ${names}]` };
    }
    // Only swap raw `images` out for bridged text when we ACTUALLY have a verified `imageSummary`.
    // If client-side bridging failed or was skipped, keep sending raw `image_url` so the server's
    // VisionBridge (with system-level native fallback & Redis cache) can inspect the image reliably!
    if (preferBridged && m.imageSummary) {
      return { content: `${m.apiContent ?? m.content}\n\n${m.imageSummary}` };
    }
    const urls = m.images.map((u) => this.imageData(u)).filter((u): u is string => !!u);
    const info = this.models.currentInfo();
    if (info && !info.capabilities.includes("vision")) {
      return { content: m.imageSummary ? `${m.apiContent ?? m.content}\n\n${m.imageSummary}` : `${m.apiContent ?? m.content}\n\n[${m.images.length} image(s) attached (${names}) — this model cannot see images; tell the user to pick a vision model to analyse them.]` };
    }
    // a picture whose file is gone: tell the model instead of silently pretending the user sent nothing
    if (!urls.length) return { content: m.imageSummary ? `${m.apiContent ?? m.content}\n\n${m.imageSummary}` : `${m.apiContent ?? m.content}\n\n[${names}: این تصویر دیگر در دسترس نیست.]` };
    return { images: urls };
  }

  /** OpenAI-format history for the next request. `flatten` turns tool rounds into plain text (model without tools). */
  private buildHistory(flatten: boolean, conv: Conversation = this.conversation): ChatMessage[][] {
    return this.buildTaggedHistory(flatten, conv).map((g) => g.msgs);
  }

  private buildTaggedHistory(
    flatten: boolean,
    conv: Conversation = this.conversation,
  ): { msgs: ChatMessage[]; kind: "user" | "summary" | "assistant" }[] {
    const groups: { msgs: ChatMessage[]; kind: "user" | "summary" | "assistant" }[] = [];
    // Keep full base64 bytes for the 3 most recent user messages with images (always including the latest message)
    const imageMsgIndexes = conv.messages
      .map((m, idx) => (m.role === "user" && !m.queued && m.images?.length ? idx : -1))
      .filter((idx) => idx >= 0);
    const recentImageSet = new Set(imageMsgIndexes.slice(-3));
    const curId = this.models.current ?? "";
    const curProvider = this.models.currentInfo()?.provider ?? curId.split("/")[0];
    const preferBridged = Boolean(this.bridgedProviders?.has(curProvider)) || needsProactiveVisionBridge(curId);

    for (let idx = 0; idx < conv.messages.length; idx++) {
      const m = conv.messages[idx];
      if (m.error && !m.toolCalls?.length) continue;
      if (m.pending && !m.toolCalls?.length) continue;
      if (m.kind === "summary") {
        groups.push({ kind: "summary", msgs: [{ role: "user", content: `[Summary of the earlier part of this conversation]\n${m.content}` }] });
        continue;
      }
      if (m.role === "user") {
        // typed but not sent yet: it belongs to the next request, not this one
        if (m.queued) continue;
        groups.push({ kind: "user", msgs: [{ role: "user", content: m.apiContent ?? m.content, ...this.imagesFor(m, recentImageSet.has(idx), preferBridged) }] });
        continue;
      }
      const calls = m.toolCalls ?? [];
      if (!calls.length) {
        if (m.content) groups.push({ kind: "assistant", msgs: [{ role: "assistant", content: m.content }] });
        continue;
      }
      const result = (c: ToolCall) => m.toolResults?.[c.id] ?? "Error: no result (the run was interrupted).";
      if (flatten) {
        const text = [m.content, ...calls.map((c) => `[tool ${c.function.name} ${c.function.arguments}]\n${result(c).slice(0, 4000)}`)].filter(Boolean).join("\n\n");
        groups.push({ kind: "assistant", msgs: [{ role: "assistant", content: text }] });
      } else {
        groups.push({
          kind: "assistant",
          msgs: [{ role: "assistant", content: m.content || null, tool_calls: calls }, ...calls.map((c): ChatMessage => ({ role: "tool", tool_call_id: c.id, content: result(c) }))],
        });
      }
    }
    return groups;
  }

  private systemFor(agent: boolean): string {
    return agent ? agentSystemPrompt(this.roots().map((r) => r.name), vscode.workspace.isTrusted, this.permissionMode === "plan", this.noFolderOpen ? this.roots()[0].fsPath : undefined) : systemPrompt();
  }

  /**
   * System prompt + history trimmed to the model's context window; consecutive user messages merged.
   * Crucially, the latest real user prompt (`kind === "user"`) is NEVER dropped — even if a single turn made
   * dozens of huge tool calls that exceed `budget` or `MAX_REQUEST_MESSAGES`, we keep the user's prompt pinned
   * and drop only older intermediate tool steps so the model never loses sight of what the user actually asked.
   */
  private buildMessages(agent: boolean, conv: Conversation = this.conversation, dropped?: { count: number }): ChatMessage[] {
    const tagged = this.buildTaggedHistory(!agent, conv);
    const info = this.models.currentInfo();
    const window = info?.contextWindow || DEFAULT_CONTEXT_WINDOW;
    const maxOut = Math.min(config.maxTokens(), info?.maxOutput || config.maxTokens());
    const budget = contextBudget(window, maxOut, config.compactAt());
    const sizes = tagged.map((g) => estimateMessages(g.msgs));

    let lastUserIdx = -1;
    for (let i = tagged.length - 1; i >= 0; i--) {
      if (tagged[i].kind === "user") {
        lastUserIdx = i;
        break;
      }
    }

    const minKeep = lastUserIdx >= 0 ? tagged.length - lastUserIdx : 1;
    let start = fitToBudget(sizes, budget, minKeep);
    // the first message after the system prompt must be a user/summary turn, never a dangling assistant/tool turn,
    // and must NEVER advance past `lastUserIdx`
    const maxStart = lastUserIdx >= 0 ? lastUserIdx : Math.max(0, tagged.length - 1);
    while (start < maxStart && tagged[start].msgs[0].role !== "user") start++;

    let selected: ChatMessage[][] = [];
    let droppedCount = start;

    // Preserve a leading summary when middle turns were evicted, if it still fits alongside the kept tail
    let tailTokens = 0;
    for (let i = start; i < tagged.length; i++) tailTokens += sizes[i];
    const keepLeadingSummary = start > 0 && tagged[0].kind === "summary" && tailTokens + sizes[0] <= budget;

    if (lastUserIdx >= 0 && (tailTokens > budget || tagged.slice(start).reduce((n, g) => n + g.msgs.length, 0) > MAX_REQUEST_MESSAGES - 2)) {
      // Single giant turn overflow: pin the user's prompt (trimming attached <context> only if necessary)
      // and keep as many of the MOST RECENT complete tool rounds after it as fit in budget & message cap.
      start = lastUserIdx;
      const userMsg = { ...tagged[lastUserIdx].msgs[0] };
      const maxUserChars = Math.floor(budget * 0.55 * 3.5);
      if (typeof userMsg.content === "string" && userMsg.content.length > maxUserChars) {
        userMsg.content = trimStoredApiContent(userMsg.content, maxUserChars);
      }
      const userTokens = estimateMessages([userMsg]);
      const pinSummary = start > 0 && tagged[0].kind === "summary" && userTokens + sizes[0] <= Math.floor(budget * 0.8);
      let remBudget = Math.max(1024, budget - userTokens - (pinSummary ? sizes[0] : 0));
      let remMsgs = MAX_REQUEST_MESSAGES - 3 - (pinSummary ? 1 : 0);
      let tailStart = tagged.length;
      while (tailStart > lastUserIdx + 1) {
        const prev = tailStart - 1;
        const gLen = tagged[prev].msgs.length;
        if (sizes[prev] > remBudget || gLen > remMsgs) break;
        remBudget -= sizes[prev];
        remMsgs -= gLen;
        tailStart = prev;
      }
      const omittedRounds = tailStart - (lastUserIdx + 1);
      droppedCount = lastUserIdx + Math.max(0, omittedRounds) - (pinSummary ? 1 : 0);
      if (pinSummary) selected.push(tagged[0].msgs);
      if (omittedRounds > 0 && typeof userMsg.content === "string") {
        userMsg.content = `${userMsg.content}\n\n[Note: ${omittedRounds} earlier tool round(s) in this turn were omitted to fit the context window; continue answering the user's request above using the latest tool results below.]`;
      }
      selected.push([userMsg], ...tagged.slice(tailStart).map((g) => g.msgs));
    } else {
      if (keepLeadingSummary) {
        selected.push(tagged[0].msgs);
        droppedCount = Math.max(0, start - 1);
      }
      selected.push(...tagged.slice(start).map((g) => g.msgs));
    }

    // Enforce MAX_REQUEST_MESSAGES on whole groups from the front while NEVER dropping the latest user group
    while (selected.length > 1 && 1 + selected.reduce((n, g) => n + g.length, 0) > MAX_REQUEST_MESSAGES) {
      const lastSelUser = selected.map((g) => g[0]?.role === "user").lastIndexOf(true);
      if (lastSelUser > 0) {
        selected.shift();
        droppedCount++;
      } else if (selected.length > 2) {
        selected.splice(1, 1);
        droppedCount++;
      } else {
        break;
      }
    }

    if (dropped) dropped.count = Math.max(0, droppedCount);

    const out: ChatMessage[] = [{ role: "system", content: this.systemFor(agent) }];
    for (const g of selected) {
      for (const msg of g) {
        const prev = out[out.length - 1];
        if (msg.role === "user" && prev.role === "user") {
          prev.content = `${prev.content}\n\n${msg.content}`;
          if (msg.images?.length) prev.images = [...(prev.images ?? []), ...msg.images];
        } else {
          out.push({ ...msg });
        }
      }
    }
    return out;
  }

  private estimateContext(agent: boolean, conv: Conversation = this.conversation): number {
    let n = estimateMessages(this.buildHistory(!agent, conv).flat());
    if (agent) n += estimateTokens(JSON.stringify(toolDefinitions(this.writeAllowed())));
    return n;
  }

  /** What the meter compares against: the room the next request really has, not the raw window. */
  private usableContext(): number {
    const info = this.models.currentInfo();
    const window = info?.contextWindow || DEFAULT_CONTEXT_WINDOW;
    const maxOut = Math.min(config.maxTokens(), info?.maxOutput || config.maxTokens());
    return contextBudget(window, maxOut, config.compactAt());
  }

  private redact(text: string, token?: string): string {
    let t = text.replace(HOOSHI_KEY_RE, "[REDACTED]");
    if (token && token.length >= 8) t = t.split(token).join("[REDACTED]");
    return t;
  }

  private async run(conversation: Conversation = this.conversation): Promise<void> {
    const cred = await this.auth.credential();
    if (!cred) return;
    const model = this.models.current;
    const info = this.models.currentInfo();
    const status = this.agentStatus();
    const agent = status.enabled;
    const controller = new AbortController();
    // the run outlives the visible chat: switching conversation leaves it working in the background
    const run: Run = { controller, conversation, startedAt: Date.now(), steps: 0 };
    this.runs.set(conversation.id, run);
    const signal = controller.signal;
    /** the conversation this run owns (never `this.conversation`, which the user may have switched away from) */
    const conv = conversation;
    const effort = reasoningEffortParam(this.effort, info?.capabilities);
    await this.warmImages(conv);
    const totals = { cost: 0, currency: "", hasCost: false };
    let rounds = 0;
    let reply: StoredMessage | undefined;
    /** identical tool calls repeated back to back: the only reason the loop stops on its own */
    let lastSignature = "";
    let repeats = 0;
    await this.pushState();

    try {
      await this.ensureImageSummaries(conv, model, cred.mode, signal).catch((e) => {
        if ((e as Error).name !== "AbortError") {
          this.log.appendLine(`[vision-bridge] pre-analysis skipped: ${(e as Error).message}`);
        }
      });
      const compactThreshold = () => {
        const window = info?.contextWindow || DEFAULT_CONTEXT_WINDOW;
        const maxOut = Math.min(config.maxTokens(), info?.maxOutput || config.maxTokens());
        return autoCompactThreshold(window, maxOut, config.compactAt());
      };
      if (config.autoCompact() && this.estimateContext(agent, conv) > compactThreshold()) {
        await this.compact(undefined, signal, conv).catch((e) => {
          this.log.appendLine(`[compact] auto-compact failed: ${(e as Error).message}`);
          void vscode.window.showWarningMessage(`فشرده‌سازی خودکار گفتگو انجام نشد (${(e as Error).message})؛ گفتگو طولانی است، پس بخش قدیمی‌ترش فرستاده نمی‌شود. دستی «فشرده‌سازی» را بزنید یا گفتگوی تازه‌ای شروع کنید.`);
        });
      }
      for (;;) {
        // If tool outputs mid-run pushed the conversation past 92% of usable budget, compact proactively between rounds
        if (rounds > 0 && config.autoCompact() && this.estimateContext(agent, conv) > Math.floor(this.usableContext() * 0.92)) {
          await this.compact(undefined, signal, conv).catch((e) => {
            this.log.appendLine(`[compact] mid-run auto-compact failed: ${(e as Error).message}`);
          });
        }
        const r: StoredMessage = { role: "assistant", content: "", pending: true };
        reply = r;
        if (rounds === 0 && !agent && status.reason && this.roots().length && config.agent.enabled()) r.notice = status.reason;
        conv.messages.push(r);
        const index = conv.messages.length - 1;
        await this.pushState();

        const dropped = { count: 0 };
        const outgoing = this.buildMessages(agent, conv, dropped);
        if (dropped.count && rounds === 0) {
          this.log.appendLine(`[context] ${dropped.count} older turn(s) did not fit the window and were not sent; auto-compact is ${config.autoCompact() ? "on" : "off"}`);
          void vscode.window.setStatusBarMessage(`$(warning) ${fa(dropped.count)} پیام قدیمی‌تر برای جا شدن در پنجرهٔ زمینه فرستاده نشد — «فشرده‌سازی» را بزنید تا خلاصه شوند.`, 8000);
        }
        const onDelta = (d: Delta) => {
          if (d.content) r.content += d.content;
          if (d.reasoning) r.reasoning = (r.reasoning ?? "") + d.reasoning;
          // deltas only reach the webview for the visible conversation; a background run repaints on state pushes
          if ((d.content || d.reasoning) && conv.id === this.conversation.id) this.post({ type: "delta", index, content: d.content, reasoning: d.reasoning });
        };
        let result: ChatResult | undefined;
        let stalls = 0;
        let partial = "";
        let visionRetried = false;
        for (;;) {
          try {
            result = await this.auth.client.chatStream(
              cred.mode,
              { model, messages: outgoing, signal, tools: agent ? toolDefinitions(this.writeAllowed()) : undefined, reasoningEffort: effort },
              onDelta,
            );
          } catch (e) {
            // the chat outgrew the model window: summarize older turns and try this same round once more
            if (e instanceof HooshiError && isContextTooLong(e) && !signal.aborted) {
              this.log.appendLine(`[context] rejected as too long: ${e.message}; compacting and retrying`);
              // the pending placeholder is kept out of the summary and put back right after
              const at = conv.messages.indexOf(r);
              if (at >= 0) conv.messages.splice(at, 1);
              const ok = await this.compact(undefined, signal, conv, 2).catch((ce) => {
                this.log.appendLine(`[compact] compact after context_too_long failed: ${(ce as Error).message}`);
                return false;
              });
              conv.messages.push(r);
              if (!ok) throw e;
              outgoing.splice(0, outgoing.length, ...this.buildMessages(agent, conv, dropped));
              continue;
            }
            throw e;
          }
          if (result.meta?.cost != null) {
            totals.cost += result.meta.cost;
            totals.hasCost = true;
            totals.currency = result.meta.currency ?? totals.currency;
          }
          this.addCost(result.meta);
          // Reactive vision auto-recovery: if an upstream relay stripped raw images into `[Attached Image]`
          // or replied in Persian/English that it cannot see/read the image, run the multimodal vision bridge
          // right away (preferring a different native provider like Gemini) and re-answer in the same turn.
          const hasUnbridgedImages = conv.messages.some((m) => m.role === "user" && !m.queued && m.images?.length && !m.imageSummary);
          if (rounds === 0 && !visionRetried && hasUnbridgedImages && !result.toolCalls.length && isBrokenVisionReply(result.content) && !signal.aborted) {
            visionRetried = true;
            const curProvider = info?.provider ?? model.split("/")[0];
            this.bridgedProviders.add(curProvider);
            const bridged = await this.ensureImageSummaries(conv, model, cred.mode, signal, true, curProvider).catch(() => false);
            if (bridged) {
              r.content = "";
              r.reasoning = undefined;
              outgoing.splice(0, outgoing.length, ...this.buildMessages(agent, conv, dropped));
              if (conv.id === this.conversation.id) await this.pushState();
              continue;
            }
          }
          // the answer was cut off (output token cap, or the connection dropped mid-reply): continue it seamlessly.
          // a dropped stream's half-streamed tool calls are never run — the continuation asks for them again
          const cutOff = (result.finishReason === "length" || result.finishReason === "interrupted" || result.interrupted) && !signal.aborted;
          if (cutOff) result.toolCalls = [];
          if (!cutOff) break;
          stalls = stalled(result, partial) ? stalls + 1 : 0;
          if (stalls >= LOOP_LIMIT) {
            r.notice = "ادامهٔ پاسخ چند بار بدون پیشرفت قطع شد.";
            break;
          }
          partial = r.content;
          this.log.appendLine(`[chat] continuing a cut-off reply (${result.finishReason ?? "interrupted"}, ${r.content.length} chars so far)`);
          if (result.content) outgoing.push({ role: "assistant", content: result.content });
          outgoing.push({ role: "user", content: result.content ? CONTINUE_PROMPT : RETRY_TOOL });
          if (conv.id === this.conversation.id) await this.pushState();
        }
        rounds++;

        if (!agent || !result.toolCalls.length) {
          r.pending = false;
          break;
        }

        // ---- execute tool calls sequentially
        r.toolCalls = result.toolCalls;
        r.toolResults = {};
        r.steps = result.toolCalls.map((c) => {
          const { args } = parseArgs(c.function.arguments);
          return { id: c.id, name: c.function.name, summary: summarizeArgs(c.function.name, args), status: "running" } satisfies UiToolStep;
        });
        r.pending = false;
        await this.pushState();
        for (let i = 0; i < result.toolCalls.length; i++) {
          const call = result.toolCalls[i];
          const step = r.steps[i];
          run.steps++;
          if (signal.aborted) {
            r.toolResults[call.id] = "Error: stopped by the user before this tool ran.";
            step.status = "error";
            step.preview = "متوقف شد";
            continue;
          }
          const { args, error } = parseArgs(call.function.arguments);
          let output: string;
          let ok: boolean;
          if (error) {
            ok = false;
            output = `Error: ${error}. Send valid JSON arguments.`;
          } else {
            const started = Date.now();
            const outcome = await runTool(this.toolHost(step, signal, run), call.function.name, args);
            ok = outcome.ok;
            output = this.redact(outcome.output, cred.token);
            this.log.appendLine(`[agent] ${call.function.name} ${step.summary} → ${ok ? "ok" : "error"} (${Date.now() - started}ms, ${output.length} chars)`);
          }
          r.toolResults[call.id] = output;
          step.status = ok ? "ok" : "error";
          step.approval = undefined;
          step.preview = output.length > 1500 ? `${output.slice(0, 1500)}\n…` : output;
          this.schedulePush();
        }
        await this.save(conv);
        if (signal.aborted) {
          r.meta = `${this.models.displayName(model)} · متوقف شد`;
          reply = undefined;
          break;
        }
        // no step budget: the agent keeps working until it has nothing left to call.
        // the one exception is a loop — the model asking for the very same tool calls over and over.
        const signature = result.toolCalls.map((c) => `${c.function.name}${c.function.arguments}`).join("\n");
        repeats = signature === lastSignature ? repeats + 1 : 1;
        lastSignature = signature;
        if (repeats >= LOOP_LIMIT) {
          r.notice = "به نظر می‌رسد در یک حلقهٔ تکراری افتاده‌ام (همان ابزارها با همان ورودی‌ها چند بار پشت سر هم)؛ برای همین متوقف شدم. اگر ادامه لازم است بنویسید «ادامه بده».";
          break;
        }
      }
      if (reply) {
        const cost = totals.hasCost ? formatCost(totals.cost, totals.currency) : undefined;
        reply.meta = [this.models.displayName(model), rounds > 1 ? `${fa(rounds)} مرحله` : undefined, cost].filter(Boolean).join(" · ");
      }
    } catch (e) {
      const target = reply ?? conv.messages.at(-1);
      if ((e as Error).name === "AbortError" || signal.aborted) {
        if (target && target.role === "assistant") target.meta = `${this.models.displayName(model)} · متوقف شد`;
      } else if (target && target.role === "assistant") {
        target.error = (e as Error).message;
        if (e instanceof HooshiError) target.errorAction = e.action;
      } else {
        await showHooshiError(e, this.auth);
      }
    } finally {
      for (const m of conv.messages) {
        m.pending = false;
        for (const s of m.steps ?? []) if (s.status === "running" || s.status === "awaiting") {
          s.status = "error";
          s.approval = undefined;
        }
      }
      for (const a of [...this.approvals.values()]) a.settle("reject");
      this.approvals.clear();
      if (this.runs.get(conv.id) === run) this.runs.delete(conv.id);
      clearTimeout(this.stateTimer);
      await this.save(conv);
      await this.pushState();
      void this.models.refreshAccount();
    }
    await this.drainQueue(conv);
  }

  /** Send the next message typed while this conversation was busy (one at a time, in order). */
  private async drainQueue(conv: Conversation): Promise<void> {
    const next = this.queued.get(conv.id)?.shift();
    if (!next) {
      this.queued.delete(conv.id);
      return;
    }
    if (!this.queued.get(conv.id)?.length) this.queued.delete(conv.id);
    const firstQueued = conv.messages.findIndex((m) => m.queued);
    if (firstQueued >= 0) conv.messages.splice(firstQueued, 1);
    await this.save(conv);
    const previous = this.conversation;
    this.conversation = conv;
    await this.send(next.text, next.opts);
    if (previous.id !== conv.id) this.conversation = previous;
  }

  /** Tool services bound to one step (for approvals shown on that step). */
  private toolHost(step: UiToolStep, signal: AbortSignal, run?: Run): ToolHost {
    const waitForUser = (approval: NonNullable<UiToolStep["approval"]>, onDecision?: (d: "accept" | "reject" | "always") => void): Promise<"accept" | "reject" | "always"> =>
      new Promise((resolve) => {
        step.status = "awaiting";
        step.approval = approval;
        if (run) run.waiting = true;
        const done = (d: "accept" | "reject" | "always") => {
          if (!this.approvals.has(step.id)) return;
          this.approvals.delete(step.id);
          if (run) run.waiting = false;
          signal.removeEventListener("abort", onAbort);
          step.status = "running";
          step.approval = undefined;
          onDecision?.(d);
          this.schedulePush();
          resolve(d);
        };
        const onAbort = () => done("reject");
        signal.addEventListener("abort", onAbort, { once: true });
        this.approvals.set(step.id, { kind: approval.kind, settle: done });
        void this.pushState();
      });

    return {
      roots: this.toolRoots(),
      trusted: vscode.workspace.isTrusted,
      signal,
      allowedCommands: config.agent.allowedCommands(),
      autoApproveCommand: () => this.permissionMode === "auto",
      approve: async (req: ApprovalRequest) => {
        if (!this.panel?.visible && !this.view?.visible) void this.reveal();
        // a background agent needs the user: say which conversation is waiting
        if (run && run.conversation.id !== this.conversation.id) {
          const title = run.conversation.title;
          const go = "نمایش گفتگو";
          if (req.kind === "command") {
            void vscode.window.showWarningMessage(`«${title}» منتظر تأیید فرمان شماست: ${req.detail}`, go).then((b) => b && void this.openConversation(run.conversation.id));
          } else {
            void vscode.window.showInformationMessage(`«${title}» منتظر تأیید شماست.`, go).then((b) => b && void this.openConversation(run.conversation.id));
          }
        }
        const d = await waitForUser({ kind: req.kind, detail: req.detail });
        return d !== "reject";
      },
      reviewEdit: async (r: EditReview) => {
        if (this.permissionMode === "acceptEdits" || this.permissionMode === "auto") return true;
        const handle = await this.diff.review(r.uri, r.exists, r.newText, `هوشی: ${r.display} ↔ پیشنهاد`);
        void waitForUser({ kind: "edit", detail: r.display }, (d) => {
          if (d === "always") void this.setPermissionMode("acceptEdits");
          handle.settle(d !== "reject");
        });
        const accepted = await handle.decision;
        this.approvals.get(step.id)?.settle(accepted ? "accept" : "reject");
        return accepted;
      },
      inspectImage: (absPath, display) => this.inspectWorkspaceImage(absPath, display, signal),
      spawnAgents: (agents, signal) => this.spawnAgents(step, agents, signal),
    };
  }

  /** Inspect an image file inside the workspace on behalf of the agent `read_file` tool via VisionBridge. */
  private async inspectWorkspaceImage(absPath: string, display: string, signal: AbortSignal): Promise<string> {
    const st = await fs.promises.stat(absPath).catch(() => undefined);
    if (!st) return `Error: File not found: ${display}`;
    if (st.size > MAX_IMAGE_BYTES) {
      return `Error: Image ${display} is larger than the ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB limit.`;
    }
    const cacheKey = `${absPath}@${st.mtimeMs}:${st.size}`;
    const cached = this.imageInspectionCache.get(cacheKey);
    if (cached) return cached;

    const bytes = await fs.promises.readFile(absPath);
    if (sniffSvg(display, bytes)) return "Error: SVG files are blocked for security reasons.";
    const dims = imageDimensions(bytes);
    if (!isSafeImageDimensions(dims)) return `Error: Image ${display} dimensions exceed safe limits.`;
    const dataUrl = imageDataUrl(bytes);
    if (!dataUrl) return `Error: ${display} is not a supported raster image (PNG/JPEG/GIF/WebP).`;

    const cred = await this.auth.credential();
    if (!cred) return "Error: Not signed in to Hooshi.";
    if (!this.models.models.length) await this.models.refresh().catch(() => undefined);

    // Prefer native Gemini vision helpers first, then any allowed vision model
    const current = this.models.current;
    const helpers = pickVisionHelperModels(this.models.models, current);
    const curInfo = this.models.currentInfo();
    if (!helpers.length && curInfo && (!curInfo.capabilities.length || curInfo.capabilities.includes("vision"))) {
      helpers.push(curInfo);
    }

    const meta: BridgedImageMeta = { name: path.basename(display), localPath: absPath, dims };
    for (const helper of helpers) {
      if (signal.aborted) break;
      try {
        let text = "";
        const res = await this.auth.client.chatStream(
          cred.mode,
          {
            model: helper.id,
            messages: [
              { role: "system", content: VISION_BRIDGE_SYSTEM_PROMPT },
              {
                role: "user",
                content: `Inspect image "${display}" thoroughly and transcribe ALL visible Persian and English text verbatim, plus describe layout, UI state, errors, tables, and visual details.`,
                images: [dataUrl],
              },
            ],
            maxTokens: 4096,
            temperature: 0.1,
            reasoningEffort: helper.capabilities.includes("reasoning") ? "low" : undefined,
            signal,
          },
          (d) => {
            if (d.content) text += d.content;
          },
        );
        this.addCost(res.meta);
        const out = (res.content || text).trim();
        if (!isBrokenVisionReply(out)) {
          const formatted = formatBridgedImagesBlock([meta], out);
          if (this.imageInspectionCache.size >= 30) {
            this.imageInspectionCache.delete(this.imageInspectionCache.keys().next().value as string);
          }
          this.imageInspectionCache.set(cacheKey, formatted);
          return formatted;
        }
      } catch (err) {
        if ((err as Error).name === "AbortError" || signal.aborted) throw err;
        this.log.appendLine(`[read_file:image] helper ${helper.id} failed for ${display}: ${(err as Error).message}`);
      }
    }

    return formatBridgedImagesBlock([meta]);
  }

  /**
   * Run sub-agents in parallel. Each is its own model conversation with a fresh context: it does not see this
   * chat, only the task it was given, and it reports back a final answer. Tools, approvals and permission mode
   * are shared, so several agents editing the workspace still go through the same diff review.
   */
  private async spawnAgents(step: UiToolStep, agents: AgentSpec[], signal: AbortSignal): Promise<AgentResult[]> {
    const started = Date.now();
    step.agents = agents.map((a, i) => ({ id: `${step.id}-${i}`, title: a.title || `ایجنت ${fa(i + 1)}`, task: a.task, group: step.id, status: "running", steps: 0, startedAt: started, files: [] }));
    this.schedulePush();
    const model = this.models.current;
    const effort = reasoningEffortParam(this.effort, this.models.currentInfo()?.capabilities);
    const tools = toolDefinitions(this.writeAllowed());
    const cred = await this.auth.credential();
    if (!cred) return agents.map((a) => ({ title: a.title, ok: false, output: "خطا: به حساب هوشی متصل نیستید.", rounds: 0, steps: 0, files: [] }));

    // bound the fan-out in case the model ever ask for more than one batch's worth at once; a full batch of 8
    // fits the server's limit, and a refusal is retried rather than shown as a failure
    const slots = Math.max(1, Math.min(agents.length, SUBAGENT_CONCURRENCY));
    let active = 0;
    const waiters: (() => void)[] = [];
    const acquire = async () => {
      if (active < slots) {
        active++;
        return;
      }
      await new Promise<void>((r) => waiters.push(r));
      active++;
    };
    const releaseSlot = () => {
      active--;
      waiters.shift()?.();
    };

    return Promise.all(
      agents.map(async (spec, i): Promise<AgentResult> => {
        await acquire();
        try {
          return await this.runSubAgent(spec, i, { step, model, effort, tools, cred, signal });
        } finally {
          releaseSlot();
        }
      }),
    );
  }

  /** One sub-agent's whole model loop; the caller has reserved a request slot for it. */
  private async runSubAgent(
    spec: AgentSpec,
    i: number,
    ctx: { step: UiToolStep; model: string; effort?: string; tools: ToolDefinition[]; cred: { mode: "account" | "apikey"; token: string }; signal: AbortSignal },
  ): Promise<AgentResult> {
    const { step, model, effort, tools, cred, signal } = ctx;
    {
        const ui = step.agents![i];
        ui.model = this.models.displayName(model);
        const files = new Set<string>();
        const messages: ChatMessage[] = [
          { role: "system", content: subagentSystemPrompt(this.roots().map((r) => r.name)) },
          { role: "user", content: spec.task },
        ];
        let rounds = 0;
        let calls = 0;
        let partial = "";
        let stalls = 0;
        let lastSignature = "";
        let repeats = 0;
        let budget = this.usableContext();
        // Keep the task pinned. Evict whole turns only: a tool result must never lose its call.
        const trim = (force = false) => {
          const before = messages.length;
          while (messages.length > 2 && (force || messages.length > MAX_REQUEST_MESSAGES || estimateMessages(messages) > budget)) {
            let end = 3;
            while (end < messages.length && messages[end].role !== "assistant") end++;
            if (end === messages.length) break;
            messages.splice(2, end - 2);
            force = false;
          }
          if (messages.length === before) return false;
          messages[1].content = `${spec.task}\n[Older turns omitted. ${calls} tool calls already made. Changed files: ${[...files].join(", ") || "none"}. Check current state before repeating edits.]`;
          return true;
        };
        try {
          for (;;) {
            if (signal.aborted) throw new Error("stopped");
            trim();
            let result: ChatResult;
            try {
              result = await this.auth.client.chatStream(cred.mode, { model, messages, signal, tools, reasoningEffort: effort }, () => undefined);
            } catch (e) {
              if (!(e instanceof HooshiError) || !isContextTooLong(e) || signal.aborted) throw e;
              budget = Math.floor(estimateMessages(messages) * 0.7);
              if (!trim(true)) throw e;
              continue;
            }
            if (signal.aborted) throw new Error("stopped");
            this.addCost(result.meta);
            rounds++;
            if (result.interrupted || result.finishReason === "length" || result.finishReason === "interrupted") {
              stalls = stalled(result, partial) ? stalls + 1 : 0;
              if (stalls >= LOOP_LIMIT) throw new Error("ادامهٔ پاسخ چند بار بدون پیشرفت قطع شد.");
              partial += result.content;
              if (result.content) messages.push({ role: "assistant", content: result.content });
              messages.push({ role: "user", content: result.content ? CONTINUE_PROMPT : RETRY_TOOL });
              ui.last = "در حال ادامهٔ پاسخ…";
              this.schedulePush();
              continue;
            }
            stalls = 0;
            if (!result.toolCalls.length) {
              result.content = partial + result.content;
              ui.status = "ok";
              ui.endedAt = Date.now();
              ui.files = [...files];
              ui.report = result.content;
              ui.last = undefined;
              this.schedulePush();
              return { title: spec.title, ok: true, output: result.content, rounds, steps: calls, files: [...files] };
            }
            partial = "";
            messages.push({ role: "assistant", content: result.content || null, tool_calls: result.toolCalls });
            for (const call of result.toolCalls) {
              if (signal.aborted) throw new Error("stopped");
              const { args, error } = parseArgs(call.function.arguments);
              let output: string;
              if (error) {
                output = `Error: ${error}. Send valid JSON arguments.`;
              } else {
                const sub: UiToolStep = { id: `${ui.id}-${call.id}`, name: call.function.name, summary: summarizeArgs(call.function.name, args), status: "running" };
                // a sub-agent has no chat of its own: its approvals surface on the spawn step
                const host = this.subAgentHost(step, sub, signal, ui.id);
                const outcome = await runTool(host, call.function.name, args);
                output = this.redact(outcome.output, cred.token);
                if (isWriteTool(call.function.name) && typeof args.path === "string") {
                  files.add(args.path);
                  ui.files = [...files];
                }
              }
              calls++;
              ui.steps = calls;
              ui.last = `${TOOL_NAMES_FA[call.function.name] ?? call.function.name} ${summarizeArgs(call.function.name, args).slice(0, 40)}`;
              this.schedulePush();
              messages.push({ role: "tool", tool_call_id: call.id, content: output });
            }
            const signature = JSON.stringify(messages.slice(-result.toolCalls.length).map((m, j) => [result.toolCalls[j].function, m.content]));
            repeats = signature === lastSignature ? repeats + 1 : 1;
            lastSignature = signature;
            if (repeats >= LOOP_LIMIT) throw new Error("ابزارها چند بار با ورودی و نتیجهٔ یکسان تکرار شدند.");
          }
        } catch (e) {
          ui.status = "error";
          ui.approval = undefined;
          ui.endedAt = Date.now();
          ui.files = [...files];
          const msg = signal.aborted ? "متوقف شد." : (e as Error).message;
          ui.report = `خطا: ${msg}`;
          ui.last = msg.slice(0, 160);
          // one agent failing must not leave the others running forever
          if (!signal.aborted) this.log.appendLine(`[agent] «${spec.title}» failed: ${msg}`);
          this.schedulePush();
          return { title: spec.title, ok: false, output: `خطا: ${msg}`, rounds, steps: calls, files: [...files] };
        }
    }
  }

  /** Tools for one sub-agent step: same workspace and approvals, but progress is reported on the spawn step. */
  private subAgentHost(step: UiToolStep, sub: UiToolStep, signal: AbortSignal, agentId: string): ToolHost {
    const base = this.toolHost(sub, signal);
    const ui = () => step.agents?.find((a) => a.id === agentId);
    const patch = (p: Partial<UiSubagent>) => Object.assign(ui() ?? {}, p);
    return {
      ...base,
      approve: async (req) => {
        patch({ status: "awaiting", approval: { kind: req.kind, detail: req.detail, id: sub.id } });
        this.schedulePush();
        try {
          return await base.approve(req);
        } finally {
          patch({ status: "running", approval: undefined });
          this.schedulePush();
        }
      },
      reviewEdit: async (r) => {
        patch({ status: "awaiting", approval: { kind: "edit", detail: r.display, id: sub.id } });
        this.schedulePush();
        try {
          return await base.reviewEdit(r);
        } finally {
          patch({ status: "running", approval: undefined });
          this.schedulePush();
        }
      },
      // agents inside agents are not a thing: one level deep
      spawnAgents: undefined,
    };
  }

  // ------------------------------------------------------------------ compaction

  async compactFromCommand(): Promise<void> {
    await this.reveal();
    await this.compactCommand();
  }

  private async compactCommand(focus?: string): Promise<void> {
    if (this.abort) {
      void vscode.window.showWarningMessage("ابتدا پاسخ فعلی را متوقف کنید یا صبر کنید تمام شود.");
      return;
    }
    const controller = new AbortController();
    const run: Run = { controller, conversation: this.conversation, startedAt: Date.now(), steps: 0 };
    this.runs.set(this.conversation.id, run);
    try {
      await this.compact(focus, controller.signal);
    } catch (e) {
      if ((e as Error).name !== "AbortError") await showHooshiError(e, this.auth);
    } finally {
      if (this.runs.get(run.conversation.id) === run) this.runs.delete(run.conversation.id);
      await this.pushState();
    }
  }

  /** Summarize older turns with the current model and keep the last few messages verbatim. */
  private async compact(focus: string | undefined, signal: AbortSignal, conv: Conversation = this.conversation, keep = KEEP_VERBATIM): Promise<boolean> {
    const cred = await this.auth.credential();
    if (!cred) return false;
    const msgs = conv.messages;
    const split = compactionSplit(
      msgs.map((m) => ({ role: m.kind === "summary" ? "summary" : m.role, skip: !!m.pending || (!!m.error && !m.toolCalls) })),
      keep,
    );
    if (split <= 0) {
      if (keep === KEEP_VERBATIM) void vscode.window.showInformationMessage("گفتگو برای فشرده‌سازی هنوز کوتاه است.");
      return false;
    }
    const agent = this.agentStatus().enabled;
    const before = this.estimateContext(agent, conv);
    const window = this.models.currentInfo()?.contextWindow || DEFAULT_CONTEXT_WINDOW;
    // Stay safely under the ~168 KB upstream relay prompt buffer so the summarisation instruction at the end is never clipped
    const maxChars = Math.min(105_000, Math.floor(window * 3.5 * 0.6));
    let transcript = msgs
      .slice(0, split)
      .map((m) => {
        if (m.kind === "summary") return `[Earlier summary]\n${m.content}`;
        if (m.role === "user") {
          const raw = m.apiContent ?? m.content;
          return `USER:\n${raw.length > 8_000 ? trimStoredApiContent(raw, 8_000) : raw}`;
        }
        const calls = (m.toolCalls ?? []).map((c) => `TOOL CALL ${c.function.name} ${c.function.arguments.slice(0, 500)}\nRESULT: ${(m.toolResults?.[c.id] ?? "").slice(0, 1500)}`);
        return [`ASSISTANT:\n${m.content}`, ...calls].join("\n");
      })
      .join("\n\n");
    if (transcript.length > maxChars) transcript = `${transcript.slice(0, Math.floor(maxChars / 3))}\n…\n${transcript.slice(transcript.length - Math.floor((maxChars * 2) / 3))}`;

    this.compacting = true;
    await this.pushState();
    try {
      const r = await this.auth.client.complete(cred.mode, {
        model: this.models.current,
        signal,
        maxTokens: 8000,
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content:
              "You compress a coding-assistant conversation so it can continue with less context. Write a dense summary in the conversation's language with these sections: Goals; Decisions and constraints; Files touched or inspected (paths, what changed); Current state; Open TODOs / next steps. Keep exact identifiers, paths, commands and error messages. No preamble.",
          },
          { role: "user", content: `${transcript}\n\n---\nSummarize the conversation above.${focus ? ` Focus especially on: ${focus}` : ""}` },
        ],
      });
      this.addCost(r.meta);
      const summary = r.content.trim();
      if (!summary) throw new HooshiError("مدل خلاصه‌ای برنگرداند؛ دوباره تلاش کنید.");
      const marker: StoredMessage = { role: "user", kind: "summary", content: summary, compact: { before, after: 0 } };
      // If a single giant turn had to split inside its own tool steps (`split > lastUserIdx`), keep the user's
      // active prompt message verbatim right after the summary so their question is never lost!
      let lastUserIdx = -1;
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === "user" && !msgs[i].kind && !msgs[i].queued) {
          lastUserIdx = i;
          break;
        }
      }
      if (lastUserIdx >= 0 && split > lastUserIdx) {
        conv.messages = [marker, msgs[lastUserIdx], ...msgs.slice(split)];
      } else {
        conv.messages = [marker, ...msgs.slice(split)];
      }
      marker.compact = { before, after: this.estimateContext(agent, conv) };
      this.log.appendLine(`[compact] ${split} messages summarized: ~${before} → ~${marker.compact.after} tokens`);
      await this.save(conv);
      return true;
    } finally {
      this.compacting = false;
    }
  }

  // ------------------------------------------------------------------ usage

  private async loadUsage(days = 14): Promise<void> {
    const cred = await this.auth.credential();
    if (!cred) {
      this.post({ type: "usage", error: "ابتدا وارد هوشی شوید." });
      return;
    }
    try {
      this.post({ type: "usage", data: await this.auth.client.usage(cred.mode, days) });
    } catch (e) {
      this.post({ type: "usage", error: (e as Error).message });
    }
  }

  /** Selection / active file + @file/PDF/Office/image attachments, safely bounded and never dumping raw binary. */
  private async collectContext(skipEditor?: boolean): Promise<{ block: string; labels: string[]; images: string[] }> {
    const parts: string[] = [];
    const labels: string[] = [];
    const images: string[] = [];

    const readAttachmentBytes = async (uri: vscode.Uri): Promise<{ bytes: Uint8Array; size: number; mtime: number } | undefined> => {
      try {
        const st = await vscode.workspace.fs.stat(uri);
        if (st.size > MAX_DOC_BYTES) {
          this.notifyAttachWarning(`حجم فایل «${path.basename(uri.path || uri.fsPath)}» بیشتر از سقف مجاز (${fa(Math.round(MAX_DOC_BYTES / (1024 * 1024)))} مگابایت) است.`);
          return undefined;
        }
        const bytes = await vscode.workspace.fs.readFile(uri);
        return { bytes, size: st.size, mtime: st.mtime };
      } catch {
        const localPath = uri.fsPath || uri.path;
        if (localPath && fs.existsSync(localPath)) {
          const st = await fs.promises.stat(localPath);
          if (st.size > MAX_DOC_BYTES) return undefined;
          const bytes = await fs.promises.readFile(localPath);
          return { bytes, size: st.size, mtime: st.mtimeMs };
        }
        return undefined;
      }
    };

    const tryAttachImage = (uri: vscode.Uri, bytes: Uint8Array, label: string): boolean => {
      const key = uri.toString();
      if (!sniffImage(bytes)) return false;
      if (bytes.length > MAX_IMAGE_BYTES) {
        this.notifyAttachWarning(`حجم تصویر «${label}» بیش از سقف مجاز (${fa(Math.round(MAX_IMAGE_BYTES / (1024 * 1024)))} مگابایت) است.`);
        return true;
      }
      const dims = imageDimensions(bytes);
      if (!isSafeImageDimensions(dims)) {
        this.notifyAttachWarning(`ابعاد تصویر «${label}» بیش از حد مجاز است و به دلایل امنیتی رد شد.`);
        return true;
      }
      const url = this.imageData(key) ?? imageDataUrl(bytes);
      if (!url) return false;
      this.rememberImage(key, url);
      if (dims) this.imageDims?.set(key, dims);
      images.push(key);
      labels.push(label);
      return true;
    };

    let budget = MAX_ATTACH_BYTES;
    const add = (label: string, text: string) => {
      if (budget <= 0) return;
      const cut = text.length > budget ? text.slice(0, budget) + `\n… [truncated: context limit of ${MAX_ATTACH_BYTES / 1000}KB reached]` : text;
      budget -= cut.length;
      parts.push(cut);
      labels.push(label);
    };

    const handlePdfAttachment = async (uri: vscode.Uri, bytes: Uint8Array, mtime: number, label: string): Promise<void> => {
      const cacheKey = `${uri.toString()}@${mtime}:${bytes.length}`;
      let res = this.docCache?.get(cacheKey);
      if (!res) {
        const statusDisp = vscode.window?.setStatusBarMessage?.(`$(file-pdf) هوشی: در حال استخراج متن «${label}»…`);
        try {
          res = await extractPdfDocument(bytes);
        } finally {
          statusDisp?.dispose();
        }
        if (this.docCache) {
          if (this.docCache.size >= 24) this.docCache.delete(this.docCache.keys().next().value as string);
          this.docCache.set(cacheKey, res);
        }
      }

      if (!res.ok) {
        const err = res.error ?? "استخراج متن این فایل PDF ناموفق بود.";
        this.notifyAttachWarning(err);
        add(label, `[فایل PDF «${label}»: ${err}]`);
        return;
      }

      // Scanned / image-only / broken-font Persian PDF → render pages via Chromium webview canvas and route through Vision!
      if (res.needsVisualFallback) {
        const rendered = await this.renderPdfInWebview(label, bytes, MAX_SCANNED_PDF_PAGES);
        if (rendered.length) {
          const dir = vscode.Uri.joinPath(this.ctx.globalStorageUri, "pasted");
          await vscode.workspace.fs.createDirectory(dir).then(undefined, () => undefined);
          for (const pageImg of rendered) {
            const m = pageImg.dataUrl.match(/^data:image\/(png|jpeg|webp);base64,(.+)$/);
            if (!m) continue;
            const ext = m[1] === "jpeg" ? "jpg" : m[1];
            const safeBase = label.replace(/\.pdf$/i, "").replace(/[^\w.\-]+/g, "_").slice(0, 48) || "pdf";
            const pageUri = vscode.Uri.joinPath(dir, `${Date.now().toString(36)}-${safeBase}-p${pageImg.page}.${ext}`);
            const pageBuf = Buffer.from(m[2], "base64");
            await vscode.workspace.fs.writeFile(pageUri, pageBuf).then(undefined, () => undefined);
            const pageKey = pageUri.toString();
            this.rememberImage(pageKey, pageImg.dataUrl);
            const dims = imageDimensions(pageBuf);
            if (dims) this.imageDims?.set(pageKey, dims);
            images.push(pageKey);
          }
          const pageNote = res.pages && res.pages > rendered.length
            ? ` (نمایش تصویری ${fa(rendered.length)} صفحهٔ اول از ${fa(res.pages)} صفحه)`
            : ` (${fa(rendered.length)} صفحهٔ تصویری)`;
          add(
            `${label}${pageNote}`,
            formatUntrustedDocument({
              name: label,
              kind: "pdf-scanned",
              pages: res.pages,
              extractedPages: `1-${rendered.length}`,
              localPath: this.localImagePath(uri.toString()),
              text: `[این PDF اسکن‌شده/تصویری است؛ ${rendered.length} صفحهٔ آن به‌صورت تصویر پیوست شده تا متن و جزئیات بصری آن‌ها خوانده شود.]${res.text ? `\n\nمتن جزئی استخراج‌شده:\n${res.text.slice(0, 4000)}` : ""}`,
            }),
          );
          return;
        }
      }

      if (res.text) {
        add(
          label,
          formatUntrustedDocument({
            name: label,
            kind: "pdf",
            pages: res.pages,
            extractedPages: res.extractedPages,
            localPath: this.localImagePath(uri.toString()),
            truncated: res.truncated,
            text: res.text,
          }),
        );
      } else {
        this.notifyAttachWarning(`متنی از «${label}» استخراج نشد.`);
        add(label, `[فایل PDF «${label}» پیوست شده اما متن قابل خواندنی در آن یافت نشد.]`);
      }
    };

    const handleAttachment = async (uri: vscode.Uri, label: string): Promise<boolean> => {
      const read = await readAttachmentBytes(uri);
      if (!read) return true;
      const { bytes, mtime } = read;

      // 1. Block SVG unconditionally for security
      if (sniffSvg(label, bytes)) {
        this.notifyAttachWarning(`فایل «${label}» (SVG) به دلایل امنیتی پذیرفته نمی‌شود.`);
        add(label, `[فایل «${label}» به دلیل فرمت SVG و ملاحظات امنیتی پذیرفته نشد.]`);
        return true;
      }

      // 2. Raster images (PNG/JPEG/GIF/WebP, plus auto-resize/convert via webview for oversized >1.4MB or BMP/TIFF/AVIF)
      const isConvertibleImg = /\.(bmp|tiff?|avif)$/i.test(label) || (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d);
      if (sniffImage(bytes) || isConvertibleImg) {
        if (bytes.length > MAX_IMAGE_BYTES) {
          this.notifyAttachWarning(`حجم تصویر «${label}» بیش از سقف مجاز (${fa(Math.round(MAX_IMAGE_BYTES / (1024 * 1024)))} مگابایت) است.`);
          return true;
        }
        const dims = imageDimensions(bytes);
        if (!isSafeImageDimensions(dims)) {
          this.notifyAttachWarning(`ابعاد تصویر «${label}» بیش از حد مجاز است و به دلایل امنیتی رد شد.`);
          return true;
        }
        const needsNormalize = isConvertibleImg || bytes.length > 1_400_000 || (dims && Math.max(dims.width, dims.height) > 2048);
        if (needsNormalize) {
          const normalized = await this.normalizeImageInWebview(label, bytes);
          if (normalized) {
            const m = normalized.match(/^data:image\/(png|jpeg|webp);base64,(.+)$/);
            if (m) {
              const normBuf = Buffer.from(m[2], "base64");
              const key = uri.toString();
              this.rememberImage(key, normalized);
              const nDims = imageDimensions(normBuf);
              if (nDims) this.imageDims?.set(key, nDims);
              images.push(key);
              labels.push(label);
              return true;
            }
          }
        }
        if (tryAttachImage(uri, bytes, label)) return true;
      }

      // 3. PDF documents (text extraction + automatic scanned-page visual fallback)
      if (sniffPdf(bytes) || /\.pdf$/i.test(label)) {
        await handlePdfAttachment(uri, bytes, mtime, label);
        return true;
      }

      // 4. Office documents (.docx / .xlsx / .pptx) with security hardening
      const office = detectOfficeKind(label, bytes);
      if (office === "macro_office") {
        const msg = "فایل‌های آفیس دارای ماکرو (.docm/.xlsm/.pptm) به دلایل امنیتی پذیرفته نمی‌شوند.";
        this.notifyAttachWarning(msg);
        add(label, `[فایل «${label}»: ${msg}]`);
        return true;
      }
      if (office === "legacy_office") {
        const msg = "فرمت قدیمی آفیس (.doc/.xls/.ppt) پشتیبانی نمی‌شود؛ لطفاً با فرمت جدید (docx/xlsx/pptx) یا PDF ذخیره کنید.";
        this.notifyAttachWarning(msg);
        add(label, `[فایل «${label}»: ${msg}]`);
        return true;
      }
      if (office) {
        const res = extractOfficeDocument(bytes, office);
        if (res.ok && res.text) {
          add(
            label,
            formatUntrustedDocument({
              name: label,
              kind: office,
              pages: res.pages,
              localPath: this.localImagePath(uri.toString()),
              truncated: res.truncated,
              text: res.text,
            }),
          );
        } else {
          const err = res.error ?? "خواندن فایل آفیس ناموفق بود.";
          this.notifyAttachWarning(err);
          add(label, `[فایل «${label}»: ${err}]`);
        }
        return true;
      }

      // 5. General binary guard — NEVER dump raw binary bytes as UTF-8 text into <context>
      if (isBinaryBytes(bytes)) {
        const msg = `فایل باینری «${label}» قابل خواندن به‌صورت متن نیست (فرمت‌های پشتیبانی‌شده: کد/متن، تصویر PNG/JPG/WebP/GIF، PDF، Word، Excel، PowerPoint).`;
        this.notifyAttachWarning(msg);
        add(label, `[${msg}]`);
        return true;
      }

      return false;
    };

    const editor = this.liveEditor();
    if (!skipEditor && this.includeEditor && editor) {
      const edLabel = this.editorLabel() ?? "editor";
      const edName = editor.document.uri.path || editor.document.uri.fsPath;
      const handledSpecial = IMAGE_NAME.test(edName) || /\.pdf$/i.test(edName) ? await handleAttachment(editor.document.uri, edLabel) : false;
      if (!handledSpecial) {
        const sel = editor.selection;
        add(edLabel, codeBlockFor(editor.document, sel.isEmpty ? undefined : sel, MAX_ATTACH_BYTES / 2));
      }
    }

    for (const uri of this.attachments) {
      if (editor && !skipEditor && this.includeEditor && uri.toString() === editor.document.uri.toString()) continue;
      const label = path.basename(uri.path || uri.fsPath) || uri.path;
      if (await handleAttachment(uri, label)) continue;
      try {
        const doc = await vscode.workspace.openTextDocument(uri);
        add(label, codeBlockFor(doc));
      } catch {
        const bytes = await vscode.workspace.fs.readFile(uri).then((b) => b, () => undefined);
        if (bytes && !isBinaryBytes(bytes)) {
          const text = Buffer.from(bytes).toString("utf8");
          if (text) add(label, `File: ${relPath(uri)}\n${fence(text)}`);
        }
      }
    }
    return { block: parts.join("\n\n"), labels, images };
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

  /** One-time repair of conversations saved when pasted images travelled as text instead of image parts. */
  private migrateStored(): void {
    const stored = this.conversations();
    const pasted = vscode.Uri.joinPath(this.ctx.globalStorageUri, "pasted").fsPath;
    let changed = false;
    const fixed = stored.map((c) => {
      const m = migrateImages(c, pasted);
      if (m !== c) changed = true;
      return m;
    });
    if (!changed) return;
    void this.ctx.workspaceState.update(STORE_KEY, fixed);
    this.log.appendLine("[migrate] pasted images in stored conversations are now sent as images");
  }

  private async save(conversation: Conversation = this.conversation): Promise<void> {
    conversation.updatedAt = Date.now();
    const slim: Conversation = {
      ...conversation,
      messages: conversation.messages.map((m) =>
        m.apiContent && m.apiContent.length > MAX_STORED_API_CONTENT ? { ...m, apiContent: trimStoredApiContent(m.apiContent, MAX_STORED_API_CONTENT) } : m,
      ),
    };
    const rest = this.conversations().filter((c) => c.id !== slim.id);
    await this.ctx.workspaceState.update(STORE_KEY, [slim, ...rest].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CONVERSATIONS));
    await this.ctx.workspaceState.update(CURRENT_KEY, slim.id);
  }

  // ------------------------------------------------------------------ auto-update detection

  get hasPendingUpdate(): ReleaseCandidate | undefined {
    const u = this.availableUpdate;
    if (!u) return undefined;
    if (this.ctx.globalState.get<string>(DISMISSED_UPDATE_KEY) === u.version) return undefined;
    return u;
  }

  private uiUpdateInfo(): UiUpdateInfo | undefined {
    const u = this.hasPendingUpdate;
    if (!u) return undefined;
    return {
      currentVersion: VERSION,
      latestVersion: u.version,
      notes: u.notes,
      releaseUrl: u.releaseUrl,
      downloadUrl: u.downloadUrl,
      showDialog: !this.updateSnoozed,
      installing: this.updateInstalling,
    };
  }

  private async dismissUpdateVersion(version: string): Promise<void> {
    await this.ctx.globalState.update(DISMISSED_UPDATE_KEY, version);
    this.updateSnoozed = false;
    this.updateEmitter.fire();
    await this.pushState();
  }

  private maybeCheckForUpdates(): void {
    if (this.availableUpdate || this.updateChecking) return;
    if (Date.now() - this.lastUpdateCheckAt < UPDATE_FOCUS_THROTTLE_MS) return;
    void this.checkForUpdates(false);
  }

  /** Background or manual check against Hooshi API, Open VSX and GitHub Releases. */
  async checkForUpdates(interactive = false): Promise<void> {
    if (this.updateChecking && !interactive) return this.updateChecking;
    this.lastUpdateCheckAt = Date.now();
    const run = async () => {
      try {
        const latest = await checkLatestRelease({
          currentVersion: VERSION,
          apiBaseUrl: config.apiBaseUrl(),
          siteUrl: config.siteUrl(),
        });
        if (!latest) {
          if (interactive) {
            void vscode.window.showInformationMessage(`شما از آخرین نسخهٔ افزونهٔ هوشی (${VERSION}) استفاده می‌کنید.`);
          }
          return;
        }
        this.availableUpdate = latest;
        if (interactive) {
          await this.ctx.globalState.update(DISMISSED_UPDATE_KEY, undefined);
          this.updateSnoozed = false;
          await this.reveal();
          this.updateEmitter.fire();
          await this.pushState();
          return;
        }
        if (this.ctx.globalState.get<string>(DISMISSED_UPDATE_KEY) === latest.version) return;
        this.updateEmitter.fire();
        await this.pushState();

        // If the Hooshi webview is closed/hidden on startup, show a gentle one-time prompt so the user still discovers the update.
        if (!this.readyHosts().length && !this.updateNotifiedInHost) {
          this.updateNotifiedInHost = true;
          const actUpdate = `به‌روزرسانی به ${latest.version}`;
          const actView = "مشاهدهٔ تغییرات";
          const actDismiss = "دیگر نشان نده";
          const pick = await vscode.window.showInformationMessage(
            `نسخهٔ جدید افزونهٔ هوشی (${latest.version}) با امکانات و بهبودهای تازه منتشر شد!`,
            actUpdate,
            actView,
            actDismiss,
          );
          if (pick === actUpdate) await this.installUpdate();
          else if (pick === actView) {
            this.updateSnoozed = false;
            await this.reveal();
            await this.pushState();
          } else if (pick === actDismiss) {
            await this.dismissUpdateVersion(latest.version);
          }
        }
      } catch (e) {
        this.log.appendLine(`[updater] check failed: ${(e as Error).message}`);
        if (interactive) {
          void vscode.window.showWarningMessage("بررسی نسخهٔ جدید ممکن نشد؛ اتصال اینترنت را بررسی کنید.");
        }
      }
    };
    this.updateChecking = run().finally(() => (this.updateChecking = undefined));
    return this.updateChecking;
  }

  /** Download and install the update automatically, falling back to the release page if blocked. */
  async installUpdate(): Promise<void> {
    const u = this.availableUpdate;
    if (!u || this.updateInstalling) return;
    this.updateInstalling = true;
    await this.pushState();

    let installed = false;
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `در حال دریافت و نصب هوشی نسخهٔ ${u.version}…`, cancellable: false },
        async () => {
          // 1. Direct trusted .vsix download (works in both VS Code and Open VSX forks)
          if (u.downloadUrl && isTrustedDownloadUrl(u.downloadUrl, config.apiBaseUrl(), config.siteUrl())) {
            try {
              const res = await fetch(u.downloadUrl, {
                headers: { "User-Agent": `hooshi-vscode/${VERSION}` },
                signal: AbortSignal.timeout(60_000),
              });
              if (res.ok) {
                const buf = Buffer.from(await res.arrayBuffer());
                // Every valid .vsix is a ZIP archive starting with PK\x03\x04
                if (buf.length > 1024 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
                  const tmpVsix = path.join(os.tmpdir(), `hooshi-ai-${u.version.replace(/[^0-9A-Za-z._-]/g, "")}.vsix`);
                  fs.writeFileSync(tmpVsix, buf);
                  try {
                    await vscode.commands.executeCommand("workbench.extensions.installExtension", vscode.Uri.file(tmpVsix));
                    installed = true;
                  } finally {
                    try { fs.unlinkSync(tmpVsix); } catch { /* ignore */ }
                  }
                }
              }
            } catch (err) {
              this.log.appendLine(`[updater] direct VSIX install failed, trying gallery install: ${(err as Error).message}`);
            }
          }
          // 2. Built-in extension gallery install (Cursor, Windsurf, Antigravity, VSCodium)
          if (!installed) {
            try {
              await vscode.commands.executeCommand("workbench.extensions.installExtension", "hooshi.hooshi-ai");
              installed = true;
            } catch (err) {
              this.log.appendLine(`[updater] gallery install failed: ${(err as Error).message}`);
            }
          }
        },
      );
    } finally {
      this.updateInstalling = false;
    }

    if (installed) {
      this.availableUpdate = undefined;
      this.updateSnoozed = false;
      this.updateEmitter.fire();
      await this.pushState();
      const reload = "بازخوانی پنجره";
      const pick = await vscode.window.showInformationMessage(
        `هوشی با موفقیت به نسخهٔ ${u.version} به‌روزرسانی شد! برای فعال شدن نسخهٔ جدید، پنجره را بازخوانی کنید.`,
        reload,
      );
      if (pick === reload) {
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
      }
      return;
    }

    await this.pushState();
    const openPage = "باز کردن صفحهٔ دانلود";
    const pick = await vscode.window.showInformationMessage(
      `نصب خودکار در این ویرایشگر نیاز به دانلود دستی فایل VSIX نسخهٔ ${u.version} دارد.`,
      openPage,
    );
    if (pick === openPage) {
      void vscode.env.openExternal(vscode.Uri.parse(u.releaseUrl));
    }
  }

  dispose(): void {
    this.abort?.abort();
    clearTimeout(this.editorTimer);
    clearTimeout(this.stateTimer);
    clearTimeout(this.updateStartupTimer);
    if (this.updateTimer) clearInterval(this.updateTimer);
    for (const w of this.pdfRenderWaiters.values()) {
      clearTimeout(w.timer);
      w.resolve({ pages: [], error: "disposed" });
    }
    this.pdfRenderWaiters.clear();
    for (const w of this.imageNormalizeWaiters.values()) {
      clearTimeout(w.timer);
      w.resolve(undefined);
    }
    this.imageNormalizeWaiters.clear();
    this.panel?.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}

const LANGS: Record<string, string> = {
  ts: "typescript", tsx: "typescriptreact", js: "javascript", jsx: "javascriptreact", py: "python", sh: "shellscript", bash: "shellscript",
  zsh: "shellscript", shell: "shellscript", yml: "yaml", md: "markdown", rb: "ruby", rs: "rust", cs: "csharp", "c#": "csharp",
  "c++": "cpp", kt: "kotlin", golang: "go", html: "html", vue: "vue", dockerfile: "dockerfile", ps1: "powershell",
};

/** The server's or an upstream provider's way of saying "this conversation no longer fits the model window". */
function isContextTooLong(e: HooshiError): boolean {
  if (e.code === "context_too_long") return true;
  return /too long|context.{0,20}(exceed|length|limit|window)|maximum context|too many tokens|prompt is too long|input is too long/i.test(e.message);
}

function languageId(lang: string): string {
  const l = lang.toLowerCase();
  return LANGS[l] ?? (l || "plaintext");
}

/**
 * Truncate stored/oversized `apiContent` (`<context>\n...\n</context>\n\n<prompt>`) by trimming ONLY the
 * `<context>` attachment block so the user's actual prompt at the tail is never cut off.
 */
export function trimStoredApiContent(apiContent: string, limit = MAX_STORED_API_CONTENT): string {
  if (apiContent.length <= limit) return apiContent;
  const closeTag = "\n</context>\n\n";
  const endIdx = apiContent.indexOf(closeTag);
  if (apiContent.startsWith("<context>\n") && endIdx > 0) {
    const tail = apiContent.slice(endIdx);
    const marker = "\n… [truncated]";
    const headBudget = limit - tail.length - marker.length;
    if (headBudget >= 256 && headBudget < endIdx) {
      return apiContent.slice(0, headBudget) + marker + tail;
    }
    if (headBudget < 256) {
      return `<context>\n… [truncated]\n</context>\n\n${apiContent.slice(endIdx + closeTag.length).slice(-Math.max(256, limit - 64))}`;
    }
  }
  return apiContent.slice(0, limit) + "\n… [truncated]";
}
