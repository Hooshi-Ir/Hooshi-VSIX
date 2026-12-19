import * as vscode from "vscode";

const cfg = () => vscode.workspace.getConfiguration("hooshi");
const trim = (u: string) => u.replace(/\/+$/, "");

export const config = {
  apiBaseUrl: () => trim(cfg().get<string>("apiBaseUrl") || "https://api.hooshi.ai"),
  siteUrl: () => trim(cfg().get<string>("siteUrl") || "https://hooshi.ai"),
  defaultModel: () => cfg().get<string>("defaultModel") || "anthropic/claude-sonnet-5-5",
  temperature: () => cfg().get<number>("temperature") ?? 0.3,
  /** the reply cap; the server clamps it to the model's max output (up to 32K) — same idea as Claude Code's 32K default */
  maxTokens: () => cfg().get<number>("maxTokens") ?? 32000,
  includeActiveFile: () => cfg().get<boolean>("includeActiveFile") ?? true,
  systemPrompt: () => cfg().get<string>("systemPrompt") || "",
  showReasoning: () => cfg().get<boolean>("showReasoning") ?? true,
  autoCompact: () => cfg().get<boolean>("autoCompact") ?? true,
  /** once the chat passes this many tokens it is compacted, and no request carries more (0 = derive from the model window) */
  compactAt: () => Math.max(0, cfg().get<number>("compactAt") ?? 250_000),
  agent: {
    enabled: () => cfg().get<boolean>("agent.enabled") ?? true,
    allowedCommands: () => (cfg().get<string[]>("agent.allowedCommands") ?? []).filter((c) => typeof c === "string" && c.trim()),
  },
  inline: {
    enabled: () => cfg().get<boolean>("inlineCompletions.enabled") ?? false,
    model: () => cfg().get<string>("inlineCompletions.model") || "anthropic/claude-haiku-5-5",
    debounceMs: () => cfg().get<number>("inlineCompletions.debounceMs") ?? 400,
    maxTokens: () => cfg().get<number>("inlineCompletions.maxTokens") ?? 128,
  },
};

/** Where to pay: plans for account sign-in (subscription), API wallet top-up for API keys. */
export function billingUrl(mode?: "account" | "apikey"): string {
  return config.siteUrl() + (mode === "apikey" ? "/console/billing" : "/app/billing");
}
