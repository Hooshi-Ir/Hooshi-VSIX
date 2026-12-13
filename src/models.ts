import * as vscode from "vscode";
import { AccountInfo, ChatResult, HooshiError, ModelInfo, parsePlanUsage, subscriptionAccount, VERSION, walletAccount } from "./api";
import { AuthManager } from "./auth";
import { billingUrl, config } from "./config";

const MODEL_KEY = "hooshi.model";

export const PROVIDER_NAMES: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic (Claude)",
  gemini: "Google Gemini",
};

/** Model catalog + selected model + plan usage / API wallet info, shared by chat, commands and status bar. */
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
    let admin: string | undefined;
    if (models.status === "fulfilled") {
      this.models = models.value.models;
      admin = await this.applyAdminDefault(models.value.defaultModel, models.value.forceDefault);
    }
    if (account.status === "fulfilled") {
      this.account = account.value;
      this.accountError = undefined;
    } else {
      this.accountError = (account.reason as Error).message;
    }
    // selected model no longer available → the admin default, else the first allowed one
    const cur = this.models.find((m) => m.id === this.current);
    if (this.models.length && (!cur || !cur.allowed)) {
      const fallback = this.models.find((m) => m.id === (admin ?? config.defaultModel()) && m.allowed) ?? this.models.find((m) => m.allowed);
      if (fallback) await this.ctx.globalState.update(MODEL_KEY, fallback.id);
    }
    this.emitter.fire();
  }

  /**
   * The admin's default model for the extension: applied on the first run after install or after the
   * extension version changes, and on every start when the admin asked for it. A model the user picked
   * in between is kept otherwise. Returns the admin default when it should win.
   */
  private async applyAdminDefault(def?: string, force?: boolean): Promise<string | undefined> {
    if (!def) return undefined;
    const key = "hooshi.defaultModelApplied";
    const stamp = `${def}@${VERSION}`;
    if (!force && this.ctx.globalState.get<string>(key) === stamp) return undefined;
    await this.ctx.globalState.update(MODEL_KEY, def);
    await this.ctx.globalState.update(key, stamp);
    return def;
  }

  /** Update plan windows / wallet balance from a chat response's metadata (no extra request). */
  updateFromMeta(meta: ChatResult["meta"]): void {
    if (!meta || !this.account) return;
    if (meta.usage && this.account.billing === "subscription") {
      this.account = subscriptionAccount(this.account.plan, parsePlanUsage(meta.usage), this.account.userName);
      this.emitter.fire();
    } else if (meta.balance != null && Number.isFinite(meta.balance) && this.account.billing === "wallet") {
      const low = this.account.low && meta.balance <= (this.account.balance ?? 0) ? true : meta.balance <= 0;
      this.account = walletAccount(meta.balance, low, this.account.userName);
      this.emitter.fire();
    }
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

  /** QuickPick grouped by provider: API price in Toman (API key) or plan availability (account). */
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
        description: m.hint ?? (m.allowed ? undefined : "در دسترس نیست"),
        detail: m.id,
        id: m.id,
        allowed: m.allowed,
      });
    }
    const choice = await vscode.window.showQuickPick(items, { title, matchOnDetail: true, placeHolder: "نام مدل را جستجو کنید…" });
    if (!choice?.id) return undefined;
    if (!choice.allowed) {
      const name = choice.label.replace("$(lock) ", "");
      if (this.auth.mode === "account") {
        const up = await vscode.window.showWarningMessage(`«${name}» در پلن فعلی شما نیست.`, "ارتقای پلن");
        if (up) void vscode.env.openExternal(vscode.Uri.parse(billingUrl("account")));
      } else {
        void vscode.window.showWarningMessage(`«${name}» در حال حاضر در دسترس نیست؛ مدل دیگری انتخاب کنید.`);
      }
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
    const mode = auth.mode ?? "account";
    const b = await vscode.window.showErrorMessage(err.message, mode === "apikey" ? "شارژ کیف پول API" : "ارتقای پلن");
    if (b) void vscode.env.openExternal(vscode.Uri.parse(billingUrl(mode)));
  } else if (err.action === "update") {
    const b = await vscode.window.showErrorMessage(err.message, "به‌روزرسانی افزونه");
    if (b) void vscode.commands.executeCommand("workbench.extensions.search", "@id:hooshi.hooshi-ai");
  } else if (err.action === "signin" && err.code === "not_signed_in") {
    const b = await vscode.window.showErrorMessage(err.message, "ورود با حساب هوشی", "کلید API");
    if (b === "ورود با حساب هوشی") await auth.signInWithAccount();
    else if (b) await auth.signInWithApiKey();
  } else if (err.action !== "signin") {
    void vscode.window.showErrorMessage(err.message);
  }
}
