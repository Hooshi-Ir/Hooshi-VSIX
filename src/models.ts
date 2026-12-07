import * as vscode from "vscode";
import { AccountInfo, HooshiError, ModelInfo, walletAccount } from "./api";
import { AuthManager } from "./auth";
import { billingUrl, config } from "./config";

const MODEL_KEY = "hooshi.model";

export const PROVIDER_NAMES: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic (Claude)",
  gemini: "Google Gemini",
};

/** Model catalog + selected model + API wallet info, shared by chat, commands and status bar. */
export class ModelStore implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  models: ModelInfo[] = [];
  account?: AccountInfo;
  accountError?: string;
  private loading?: Promise<void>;

  constructor(private readonly ctx: vscode.ExtensionContext, private readonly auth: AuthManager) {}

  get current(): string {
    return this.ctx.globalState.get<string>(MODEL_KEY) || config.defaultModel();
  }

  currentInfo(): ModelInfo | undefined {
    return this.models.find((m) => m.id === this.current);
  }

  displayName(id = this.current): string {
    return this.models.find((m) => m.id === id)?.name ?? id.split("/").pop() ?? id;
  }

  async setCurrent(id: string): Promise<void> {
    await this.ctx.globalState.update(MODEL_KEY, id);
    this.emitter.fire();
  }

  /** Reload models and account info (deduplicated). */
  refresh(): Promise<void> {
    this.loading ??= this.load().finally(() => (this.loading = undefined));
    return this.loading;
  }

  private async load(): Promise<void> {
    const cred = await this.auth.credential();
    if (!cred) {
      this.models = [];
      this.account = undefined;
      this.emitter.fire();
      return;
    }
    const [models, account] = await Promise.allSettled([this.auth.client.listModels(cred.mode), this.auth.client.account(cred.mode)]);
    if (models.status === "fulfilled") this.models = models.value;
    if (account.status === "fulfilled") {
      this.account = account.value;
      this.accountError = undefined;
    } else {
      this.accountError = (account.reason as Error).message;
    }
    // selected model no longer available → first allowed one
    const cur = this.models.find((m) => m.id === this.current);
    if (this.models.length && (!cur || !cur.allowed)) {
      const fallback = this.models.find((m) => m.id === config.defaultModel() && m.allowed) ?? this.models.find((m) => m.allowed);
      if (fallback) await this.ctx.globalState.update(MODEL_KEY, fallback.id);
    }
    this.emitter.fire();
  }

  /** Update the wallet balance reported with a chat response (no extra request). */
  updateBalance(balance: number | undefined): void {
    if (balance == null || !Number.isFinite(balance) || !this.account) return;
    const low = this.account.low && balance <= this.account.balance ? true : balance <= 0;
    this.account = walletAccount(balance, low, this.account.userName);
    this.emitter.fire();
  }

  async refreshAccount(): Promise<void> {
    const cred = await this.auth.credential();
    if (!cred) return;
    try {
      this.account = await this.auth.client.account(cred.mode);
      this.accountError = undefined;
    } catch (e) {
      this.accountError = (e as Error).message;
    }
    this.emitter.fire();
  }

  /** QuickPick grouped by provider, with each model's API price in Toman. */
  async pick(title = "انتخاب مدل هوشی"): Promise<string | undefined> {
    if (!this.models.length) await this.refresh();
    if (!this.models.length) {
      void vscode.window.showWarningMessage("فهرست مدل‌ها دریافت نشد. ابتدا وارد هوشی شوید.");
      return undefined;
    }
    type Item = vscode.QuickPickItem & { id?: string; allowed?: boolean };
    const items: Item[] = [];
    let last = "";
    for (const m of [...this.models].sort((a, b) => providerOrder(a.provider) - providerOrder(b.provider))) {
      if (m.provider !== last) {
        items.push({ label: PROVIDER_NAMES[m.provider] ?? m.provider, kind: vscode.QuickPickItemKind.Separator });
        last = m.provider;
      }
      items.push({
        label: `${m.id === this.current ? "$(check) " : m.allowed ? "" : "$(lock) "}${m.name}`,
        description: m.allowed ? m.hint : "در دسترس نیست",
        detail: m.id,
        id: m.id,
        allowed: m.allowed,
      });
    }
    const choice = await vscode.window.showQuickPick(items, { title, matchOnDetail: true, placeHolder: "نام مدل را جستجو کنید…" });
    if (!choice?.id) return undefined;
    if (!choice.allowed) {
      void vscode.window.showWarningMessage(`«${choice.label.replace("$(lock) ", "")}» در حال حاضر در دسترس نیست؛ مدل دیگری انتخاب کنید.`);
      return undefined;
    }
    return choice.id;
  }

  async selectInteractive(): Promise<void> {
    const id = await this.pick();
    if (id) await this.setCurrent(id);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

function providerOrder(p: string): number {
  const i = Object.keys(PROVIDER_NAMES).indexOf(p);
  return i === -1 ? 99 : i;
}

/** Show an error with the right follow-up button (billing page / sign in). */
export async function showHooshiError(e: unknown, auth: AuthManager): Promise<void> {
  if ((e as Error)?.name === "AbortError") return;
  const err = e instanceof HooshiError ? e : new HooshiError((e as Error)?.message ?? String(e));
  if (err.action === "billing") {
    const b = await vscode.window.showErrorMessage(err.message, "شارژ کیف پول API");
    if (b) void vscode.env.openExternal(vscode.Uri.parse(billingUrl()));
  } else if (err.action === "signin" && err.code === "not_signed_in") {
    const b = await vscode.window.showErrorMessage(err.message, "ورود با حساب هوشی", "کلید API");
    if (b === "ورود با حساب هوشی") await auth.signInWithAccount();
    else if (b) await auth.signInWithApiKey();
  } else if (err.action !== "signin") {
    void vscode.window.showErrorMessage(err.message);
  }
}
