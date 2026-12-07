import * as vscode from "vscode";
import { BALANCE_CODES, HooshiError, PLAN_CODES } from "./api";
import { AuthManager } from "./auth";
import { billingUrl, config } from "./config";
import { relPath } from "./prompts";
import { clean } from "./text";

const PREFIX_CHARS = 4000;
const SUFFIX_CHARS = 1500;

/** Ghost-text completions (off by default — every suggestion is a billed request). */
export class InlineProvider implements vscode.InlineCompletionItemProvider {
  private controller?: AbortController;
  private pausedUntil = 0;
  private warned = false;

  constructor(private readonly auth: AuthManager, private readonly log: vscode.OutputChannel) {}

  async provideInlineCompletionItems(
    doc: vscode.TextDocument,
    pos: vscode.Position,
    ctx: vscode.InlineCompletionContext,
    token: vscode.CancellationToken,
  ): Promise<vscode.InlineCompletionItem[] | undefined> {
    if (!config.inline.enabled() || Date.now() < this.pausedUntil) return undefined;
    if (!["file", "untitled", "vscode-remote", "vscode-userdata"].includes(doc.uri.scheme)) return undefined;
    if (ctx.selectedCompletionInfo) return undefined; // let the suggest widget win
    const cred = await this.auth.credential();
    if (!cred) return undefined;

    // debounce: wait for a pause in typing; VS Code cancels the token on the next keystroke
    await new Promise((r) => setTimeout(r, config.inline.debounceMs()));
    if (token.isCancellationRequested) return undefined;

    this.controller?.abort();
    const controller = (this.controller = new AbortController());
    const sub = token.onCancellationRequested(() => controller.abort());

    const offset = doc.offsetAt(pos);
    const text = doc.getText();
    const prefix = text.slice(Math.max(0, offset - PREFIX_CHARS), offset);
    const suffix = text.slice(offset, offset + SUFFIX_CHARS);
    const linePrefix = doc.lineAt(pos.line).text.slice(0, pos.character);

    try {
      const r = await this.auth.client.complete(cred.mode, {
        model: config.inline.model(),
        purpose: "completion",
        maxTokens: config.inline.maxTokens(),
        temperature: 0.1,
        signal: controller.signal,
        messages: [
          {
            role: "system",
            content:
              "You are a code completion engine. The user sends source code with a <CURSOR> marker. " +
              "Reply with ONLY the exact text to insert at <CURSOR>: no explanations, no Markdown fences, do not repeat code that is already before or after the cursor. " +
              "Prefer completing the current statement or the next few lines of the current block. If nothing sensible fits, reply with an empty message.",
          },
          { role: "user", content: `File: ${relPath(doc.uri)} (${doc.languageId})\n<PREFIX>${prefix}<CURSOR>${suffix}</SUFFIX>` },
        ],
      });
      if (token.isCancellationRequested) return undefined;
      const insert = clean(r.content, linePrefix, suffix);
      if (!insert.trim()) return undefined;
      return [new vscode.InlineCompletionItem(insert, new vscode.Range(pos, pos))];
    } catch (e) {
      if ((e as Error).name === "AbortError") return undefined;
      this.log.appendLine(`[inline] ${(e as Error).message}`);
      const noBalance = e instanceof HooshiError && (e.status === 402 || (!!e.code && (BALANCE_CODES.includes(e.code) || PLAN_CODES.includes(e.code))));
      if (e instanceof HooshiError && (noBalance || e.status === 401 || e.status === 403 || e.status === 426)) {
        this.pausedUntil = Date.now() + 10 * 60_000; // don't hammer the server while the plan window is full / the wallet is empty
        if (!this.warned) {
          this.warned = true;
          const mode = this.auth.mode ?? "account";
          const topUp = mode === "apikey" ? "شارژ کیف پول API" : "ارتقای پلن";
          const b = await vscode.window.showWarningMessage(`تکمیل خودکار هوشی متوقف شد: ${e.message}`, ...(noBalance ? [topUp] : []), "خاموش کردن تکمیل خودکار");
          if (b === topUp) void vscode.env.openExternal(vscode.Uri.parse(billingUrl(mode)));
          if (b === "خاموش کردن تکمیل خودکار") await vscode.workspace.getConfiguration("hooshi").update("inlineCompletions.enabled", false, vscode.ConfigurationTarget.Global);
        }
      } else if (e instanceof HooshiError && e.status === 429) {
        this.pausedUntil = Date.now() + 30_000;
      }
      return undefined;
    } finally {
      sub.dispose();
      if (this.controller === controller) this.controller = undefined;
    }
  }
}
