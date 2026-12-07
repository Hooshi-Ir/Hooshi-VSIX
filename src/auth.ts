import * as os from "os";
import * as vscode from "vscode";
import { Credential, HooshiClient, HooshiError, Mode } from "./api";
import { billingUrl, config } from "./config";

const MODE_KEY = "hooshi.mode";
const USER_KEY = "hooshi.userName";
const SECRET: Record<Mode, string> = { account: "hooshi.ideToken", apikey: "hooshi.apiKey" };

/** Holds the active connection (device-login token or API key). Secrets live only in SecretStorage. */
export class AuthManager implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  readonly client: HooshiClient;
  private cached?: Credential | null;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.client = new HooshiClient(() => this.credential(), (mode) => void this.handleUnauthorized(mode));
    this.disposables.push(
      this.emitter,
      ctx.secrets.onDidChange((e) => {
        if (Object.values(SECRET).includes(e.key)) {
          this.cached = undefined;
          this.emitter.fire();
        }
      }),
    );
  }

  get mode(): Mode | undefined {
    const m = this.ctx.globalState.get<string>(MODE_KEY);
    // versions before 0.3.0 stored the device-login mode as "subscription"
    return m === "subscription" ? "account" : (m as Mode | undefined);
  }

  get userName(): string | undefined {
    return this.ctx.globalState.get<string>(USER_KEY);
  }

  async credential(): Promise<Credential | undefined> {
    if (this.cached !== undefined) return this.cached ?? undefined;
    const mode = this.mode;
    const token = mode ? await this.ctx.secrets.get(SECRET[mode]) : undefined;
    this.cached = mode && token ? { mode, token } : null;
    return this.cached ?? undefined;
  }

  async isSignedIn(): Promise<boolean> {
    return !!(await this.credential());
  }

  private async setCredential(mode: Mode, token: string, userName?: string): Promise<void> {
    await this.ctx.secrets.store(SECRET[mode], token);
    await this.ctx.globalState.update(MODE_KEY, mode);
    await this.ctx.globalState.update(USER_KEY, userName);
    this.cached = { mode, token };
    this.emitter.fire();
  }

  // ------------------------------------------------------------------ Hooshi account (device flow, billed from the API wallet)

  async signInWithAccount(): Promise<boolean> {
    let start;
    try {
      start = await this.client.startDevice(`VS Code — ${os.hostname()}`);
    } catch (e) {
      void vscode.window.showErrorMessage(`شروع ورود ناموفق بود: ${(e as Error).message}`);
      return false;
    }
    const url = start.verification_uri_complete ?? `${start.verification_uri}?code=${encodeURIComponent(start.user_code)}`;
    await vscode.env.clipboard.writeText(start.user_code);
    await vscode.env.openExternal(vscode.Uri.parse(url));

    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `ورود به هوشی — کد تأیید: ${start.user_code}`,
        cancellable: true,
      },
      async (progress, cancel) => {
        progress.report({ message: "در مرورگر وارد حساب هوشی شوید و اتصال را تأیید کنید (کد در کلیپ‌بورد کپی شد)…" });
        let interval = Math.max(1, start.interval || 3) * 1000;
        const deadline = Date.now() + (start.expires_in || 600) * 1000;
        while (Date.now() < deadline) {
          await sleep(interval, cancel);
          if (cancel.isCancellationRequested) return "cancelled" as const;
          const r = await this.client.pollDevice(start.device_code);
          if (r.token) {
            await this.setCredential("account", r.token, r.userName);
            return "ok" as const;
          }
          if (r.error === "slow_down") interval += 5000;
          else if (r.error === "access_denied") return "denied" as const;
          else if (r.error === "expired_token") return "expired" as const;
          else if (r.error && !["authorization_pending", "network"].includes(r.error)) return "failed" as const;
        }
        return "expired" as const;
      },
    );

    const messages = {
      denied: "اتصال در مرورگر رد شد.",
      expired: "کد ورود منقضی شد؛ دوباره تلاش کنید.",
      failed: "ورود ناموفق بود؛ دوباره تلاش کنید.",
    } as const;
    if (result === "ok") {
      void vscode.window.showInformationMessage(`به هوشی متصل شدید${this.userName ? ` (${this.userName})` : ""}. 🎉`);
      return true;
    }
    if (result !== "cancelled") {
      const again = await vscode.window.showWarningMessage(messages[result], "تلاش دوباره");
      if (again) return this.signInWithAccount();
    }
    return false;
  }

  // ------------------------------------------------------------------ API key

  async signInWithApiKey(): Promise<boolean> {
    const key = await vscode.window.showInputBox({
      title: "کلید API هوشی",
      prompt: `کلید را از ${config.siteUrl()}/console/keys بسازید. هزینه از کیف پول API کم می‌شود.`,
      placeHolder: "hk-…",
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim().startsWith("hk-") ? undefined : "کلید هوشی با hk- شروع می‌شود."),
    });
    if (!key) return false;
    try {
      const b = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "بررسی کلید API…" }, () => this.client.checkApiKey(key.trim()));
      await this.setCredential("apikey", key.trim());
      if (b.balance < b.minRequired || b.balance <= 0) {
        const open = await vscode.window.showWarningMessage("کلید ذخیره شد، ولی موجودی کیف پول API کافی نیست.", "شارژ کیف پول");
        if (open) void vscode.env.openExternal(vscode.Uri.parse(billingUrl()));
      } else {
        void vscode.window.showInformationMessage(`کلید API ذخیره شد. موجودی: ${Math.round(b.balance).toLocaleString("fa-IR")} تومان`);
      }
      return true;
    } catch (e) {
      if (e instanceof HooshiError && e.status === 402) {
        // valid key, empty wallet
        await this.setCredential("apikey", key.trim());
        const open = await vscode.window.showWarningMessage("کلید ذخیره شد، ولی موجودی کیف پول API کافی نیست.", "شارژ کیف پول");
        if (open) void vscode.env.openExternal(vscode.Uri.parse(billingUrl()));
        return true;
      }
      void vscode.window.showErrorMessage((e as Error).message);
      return false;
    }
  }

  // ------------------------------------------------------------------ sign out

  async signOut(silent = false): Promise<void> {
    const mode = this.mode;
    if (mode === "account") await this.client.logout();
    for (const k of Object.values(SECRET)) await this.ctx.secrets.delete(k);
    await this.ctx.globalState.update(MODE_KEY, undefined);
    await this.ctx.globalState.update(USER_KEY, undefined);
    this.cached = null;
    this.emitter.fire();
    if (!silent) void vscode.window.showInformationMessage("از حساب هوشی خارج شدید.");
  }

  async switchMode(): Promise<void> {
    const pick = await vscode.window.showQuickPick(
      [
        { label: "$(account) ورود با حساب هوشی", description: "پرداخت به‌ازای مصرف از کیف پول API", mode: "account" as Mode },
        { label: "$(key) استفاده با کلید API", description: "پرداخت به‌ازای مصرف از کیف پول API (کلید hk-…)", mode: "apikey" as Mode },
      ],
      { title: "روش اتصال به هوشی" },
    );
    if (!pick) return;
    if (pick.mode === "account") await this.signInWithAccount();
    else await this.signInWithApiKey();
  }

  private async handleUnauthorized(mode: Mode): Promise<void> {
    await this.ctx.secrets.delete(SECRET[mode]);
    this.cached = null;
    this.emitter.fire();
    const choice = await vscode.window.showWarningMessage(
      mode === "apikey" ? "کلید API هوشی نامعتبر است." : "اتصال VS Code به حساب هوشی لغو شده یا منقضی شده است.",
      mode === "apikey" ? "وارد کردن کلید جدید" : "ورود دوباره",
    );
    if (choice) await (mode === "apikey" ? this.signInWithApiKey() : this.signInWithAccount());
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}

function sleep(ms: number, token: vscode.CancellationToken): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    const sub = token.onCancellationRequested(done);
    function done() {
      clearTimeout(t);
      sub.dispose();
      resolve();
    }
  });
}
