// Messages exchanged between the extension host and the chat webview (no vscode imports here).

export type Mode = "subscription" | "apikey";

export interface UiMessage {
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  /** labels of attached context (files / selection) */
  context?: string[];
  error?: string;
  errorAction?: "billing" | "signin";
  /** e.g. "Claude Sonnet 5.5 · ۳٫۲ اعتبار" */
  meta?: string;
  pending?: boolean;
}

export interface UiModel {
  id: string;
  name: string;
  provider: string;
  providerName: string;
  allowed: boolean;
  hint?: string;
}

export interface UiState {
  signedIn: boolean;
  mode?: Mode;
  userName?: string;
  models: UiModel[];
  model: string;
  account?: string;
  accountDetail?: string;
  conversationId: string;
  messages: UiMessage[];
  busy: boolean;
  attachments: { label: string; path: string }[];
  includeEditor: boolean;
  editorLabel?: string;
  history: { id: string; title: string; updatedAt: number }[];
}

export type ToWebview =
  | { type: "state"; state: UiState }
  | { type: "delta"; index: number; content?: string; reasoning?: string }
  | { type: "editor"; label?: string }
  | { type: "prefill"; text: string }
  | { type: "showHistory" };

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
  | { type: "openLink"; href: string };
