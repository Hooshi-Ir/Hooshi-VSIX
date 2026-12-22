// Messages exchanged between the extension host and the chat webview (no vscode imports here).

/** "account" = device login, "apikey" = hk-… key; both billed from the API wallet */
export type Mode = "account" | "apikey";

export interface UiMessage {
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  /** labels of attached context (files / selection) */
  context?: string[];
  error?: string;
  errorAction?: "billing" | "signin" | "update";
  /** e.g. "Claude Sonnet 5.5 · ۱٬۲۳۴ تومان" */
  meta?: string;
  pending?: boolean;
  /** agent tool calls made in this round */
  steps?: UiToolStep[];
  /** "summary" = compacted history marker (sent to the model as context) */
  kind?: "summary";
  /** estimated tokens before/after compaction */
  compact?: { before: number; after: number };
  /** informational line shown above the reply (e.g. "this model has no tool support") */
  notice?: string;
  /** pictures attached to this user message, as data: URLs (shown as thumbnails) */
  pictures?: string[];
  /** typed while the agent was working: the next request will carry it */
  queued?: boolean;
}

export interface UiToolStep {
  id: string;
  name: string;
  /** short argument summary, e.g. a path or command */
  summary: string;
  status: "running" | "ok" | "error" | "awaiting";
  /** first part of the result */
  preview?: string;
  /** set while waiting for the user */
  approval?: { kind: "edit" | "command" | "secret"; detail: string };
  /** agents this step started (spawn_agents): their progress while they work */
  agents?: UiSubagent[];
}

/** One agent started by spawn_agents. */
export interface UiSubagent {
  id: string;
  title: string;
  /** the task it was given, in full */
  task?: string;
  status: "running" | "ok" | "error" | "awaiting";
  /** tool calls it has made so far */
  steps: number;
  /** what it is doing right now (a file, a command, a search…) */
  last?: string;
  /** when it started / finished (epoch ms) */
  startedAt?: number;
  endedAt?: number;
  /** files it created or edited */
  files?: string[];
  /** its final report, once it is done */
  report?: string;
  /** the model it runs on */
  model?: string;
  /** which spawn_agents call started it (agents from the same batch are siblings) */
  group?: string;
  /** set while it waits for the user (id = the step the decision is sent to) */
  approval?: { kind: "edit" | "command" | "secret"; detail: string; id: string };
}

export type Effort = "auto" | "low" | "medium" | "high" | "xhigh";

export interface UiUsage {
  mode: Mode;
  /** "تومان" (API wallet) or "درخواست" (subscription: amounts are request counts) */
  unit: string;
  days: number;
  /** subscription (account sign-in): plan name and window percentages */
  plan?: string;
  windows?: { fiveHour: { usedPercent: number; resetsAt?: string }; week: { usedPercent: number; resetsAt?: string } };
  /** API wallet balance in Toman */
  balance?: number;
  /** balance is low: show a top-up warning */
  low?: boolean;
  totals: { requests: number; inputTokens: number; outputTokens: number; amount: number };
  daily: { date: string; amount: number; requests: number }[];
  byModel: { model: string; requests: number; inputTokens: number; outputTokens: number; amount: number }[];
}

export interface UiModel {
  id: string;
  name: string;
  provider: string;
  providerName: string;
  allowed: boolean;
  hint?: string;
  contextWindow?: number;
  tools: boolean;
  reasoning: boolean;
}

/** How much the agent may do on its own (Claude-style permission modes). */
export type PermissionMode = "manual" | "acceptEdits" | "plan" | "auto";

export const PERMISSION_MODES: { id: PermissionMode; label: string; description: string; icon: string }[] = [
  { id: "manual", label: "دستی", description: "هوشی پیش از هر ویرایش و بیشتر فرمان‌ها از شما اجازه می‌گیرد", icon: "hand" },
  { id: "acceptEdits", label: "ویرایش خودکار", description: "هوشی فایل‌های پروژه را بدون پرسیدن ویرایش و ایجاد می‌کند", icon: "code" },
  { id: "plan", label: "طرح", description: "هوشی کد را بررسی می‌کند و پیش از هر تغییری یک طرح ارائه می‌دهد", icon: "plan" },
  { id: "auto", label: "خودکار", description: "پس از یک بار تأیید، همهٔ فرمان‌ها و ویرایش‌ها را بدون پرسیدن اجرا می‌کند", icon: "bolt" },
];

export interface UiUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  notes?: string;
  releaseUrl: string;
  downloadUrl?: string;
  /** true when the modal dialog should be presented (false when snoozed for this session, though topbar pill remains) */
  showDialog: boolean;
  installing?: boolean;
}

export interface UiState {
  signedIn: boolean;
  mode?: Mode;
  userName?: string;
  models: UiModel[];
  model: string;
  account?: string;
  accountDetail?: string;
  /** API wallet balance is low / a plan window is almost full */
  lowBalance?: boolean;
  conversationId: string;
  messages: UiMessage[];
  busy: boolean;
  attachments: { label: string; path: string; kind?: "image" | "pdf" | "docx" | "xlsx" | "pptx" | "file" }[];
  includeEditor: boolean;
  editorLabel?: string;
  history: { id: string; title: string; updatedAt: number }[];
  effort: Effort;
  /** the selected model reports the "reasoning" capability */
  showEffort: boolean;
  showReasoning: boolean;
  agent: {
    /** tools are sent with requests */
    enabled: boolean;
    /** why tools are off (model without tool support, setting, no folder) */
    reason?: string;
    /** one-click fix for `reason` */
    fix?: "openFolder" | "enableAgent" | "pickModel";
    trusted: boolean;
  };
  permissionMode: PermissionMode;
  context: { used: number; window: number; level: "ok" | "warn" | "full" };
  /** running cost (Toman) of this VS Code session */
  session?: string;
  compacting: boolean;
  /** agents working in other conversations right now (this one, if busy, is the visible chat) */
  tasks: UiTask[];
  /** sub-agents started in this conversation (spawn_agents), newest run first */
  agents: UiSubagent[];
  /** set when a newer extension release is available and has not been permanently dismissed */
  update?: UiUpdateInfo;
}

/** A conversation the agent is still working on in the background. */
export interface UiTask {
  conversationId: string;
  title: string;
  /** when this run started (epoch ms) */
  startedAt: number;
  /** tool steps finished so far in this run */
  steps: number;
  /** the agent is blocked waiting for an approval in that conversation */
  waiting?: boolean;
}

export const SLASH_COMMANDS: { name: string; args?: string; description: string }[] = [
  { name: "compact", args: "[تمرکز]", description: "خلاصه کردن گفتگو برای آزاد کردن فضای زمینه" },
  { name: "clear", description: "شروع گفتگوی جدید" },
  { name: "model", args: "[نام]", description: "انتخاب مدل" },
  { name: "effort", args: "<auto|low|medium|high|xhigh>", description: "میزان فکر کردن مدل" },
  { name: "usage", description: "مصرف و سقف پلن / کیف پول API" },
  { name: "mode", args: "<manual|acceptEdits|plan|auto>", description: "حالت کار عامل (دستی، ویرایش خودکار، طرح، خودکار)" },
  { name: "history", description: "گفتگوهای قبلی این پروژه" },
  { name: "attach", description: "پیوست فایل از پروژه" },
];

export type ToWebview =
  | { type: "state"; state: UiState }
  | { type: "delta"; index: number; content?: string; reasoning?: string }
  | { type: "editor"; label?: string }
  | { type: "prefill"; text: string }
  | { type: "showHistory" }
  | { type: "showUsage" }
  | { type: "usage"; data?: UiUsage; error?: string }
  | { type: "renderPdf"; requestId: string; name: string; data: string; maxPages: number }
  | { type: "normalizeImage"; requestId: string; name: string; mime: string; data: string }
  | { type: "toast"; level: "info" | "warn" | "error"; text: string };

export type FromWebview =
  | { type: "ready" }
  | { type: "send"; text: string }
  | { type: "stop" }
  | { type: "retry" }
  | { type: "newChat" }
  | { type: "setModel"; id: string }
  | { type: "pickModel" }
  | { type: "signIn" }
  | { type: "useApiKey" }
  | { type: "openBilling" }
  | { type: "copy"; code: string }
  | { type: "insert"; code: string }
  | { type: "apply"; code: string; lang: string }
  | { type: "newFile"; code: string; lang: string }
  | { type: "attachFile" }
  | { type: "removeAttachment"; index: number }
  | { type: "toggleEditor" }
  | { type: "loadConversation"; id: string }
  | { type: "deleteConversation"; id: string }
  | { type: "openLink"; href: string }
  | { type: "setEffort"; effort: Effort }
  | { type: "approve"; id: string; decision: "accept" | "reject" | "always" }
  | { type: "setPermissionMode"; mode: PermissionMode }
  | { type: "executePlan"; mode: PermissionMode }
  | { type: "attachFromDisk" }
  | { type: "attachUris"; uris: string[] }
  | { type: "pasteFiles"; files: { name: string; mime: string; data: string }[] }
  | { type: "pdfRendered"; requestId: string; pages: { page: number; dataUrl: string }[]; error?: string }
  | { type: "imageNormalized"; requestId: string; dataUrl?: string; error?: string }
  | { type: "fileRejected"; reason: string }
  | { type: "agentFix"; fix: "openFolder" | "enableAgent" | "pickModel" }
  | { type: "compact"; focus?: string }
  | { type: "slash"; name: string; arg: string }
  | { type: "loadUsage"; days?: number }
  | { type: "openInEditor" }
  | { type: "updateNow" }
  | { type: "snoozeUpdate" }
  | { type: "dismissUpdate"; version: string }
  | { type: "openUpdateDialog" };
