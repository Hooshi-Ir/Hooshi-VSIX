import * as crypto from "crypto";
import * as os from "os";
import * as vscode from "vscode";
import { Credential, HooshiClient, HooshiError, Mode, SessionTokens } from "./api";
import { billingUrl, config } from "./config";

const MODE_KEY = "hooshi.mode";
const USER_KEY = "hooshi.userName";
/** account sign-in: JSON SessionTokens (0.4+) */
const SESSION_SECRET = "hooshi.ideSession";
/** account sign-in before 0.4: a long-lived token (works until the server's legacy cutoff) */
const LEGACY_SECRET = "hooshi.ideToken";
const API_KEY_SECRET = "hooshi.apiKey";
const SECRETS = [SESSION_SECRET, LEGACY_SECRET, API_KEY_SECRET];
/** refresh this long before the access token expires */
const REFRESH_EARLY_MS = 2 * 60_000;

/**
 * Holds the active connection. Secrets live only in SecretStorage (shared by all VS Code windows).
 *
 * Account sign-in = the user's subscription. Like Claude Code / Codex, the credential is tied to this device and
 * to the official extension: a 1-hour access token sent with the device id, renewed with a single-use refresh
 * token. If the same refresh token is used twice (copied to another machine), the server revokes the session.
 */
export class AuthManager implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  readonly client: HooshiClient;
  /** sha256 of VS Code's machine id: identifies this device without revealing the raw id */
  readonly deviceId = crypto.createHash("sha256").update(`hooshi:${vscode.env.machineId}`).digest("hex");
  private cached?: Credential | null;
  private session?: SessionTokens;
  private refreshing?: Promise<boolean>;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.client = new HooshiClient({
      credential: () => this.credential(),
      refresh: () => this.refresh(true),
      onUnauthorized: (mode, code) => void this.handleUnauthorized(mode, code),
      deviceId: this.deviceId,
    });
    this.disposables.push(
      this.emitter,
      ctx.secrets.onDidChange((e) => {
        if (!SECRETS.includes(e.key)) return;
        const before = this.cached?.token;
        this.cached = undefined;
        this.session = undefined;
        // another window rotated the session: same sign-in, nothing to reload
        if (e.key === SESSION_SECRET) {
          void this.credential().then((c) => {
            if (!before || !c || c.mode !== "account") this.emitter.fire();
          });
        } else {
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
    const mode = this.mode;
    if (mode === "account") {
      if (this.cached === undefined) await this.loadSession();
      // renew a little before expiry so requests don't bounce off a 401
      if (this.session?.refreshToken && this.session.expiresAt - Date.now() < REFRESH_EARLY_MS) await this.refresh(false);
      return this.cached ?? undefined;
    }
    if (this.cached !== undefined) return this.cached ?? undefined;
    const token = mode ? await this.ctx.secrets.get(API_KEY_SECRET) : undefined;
    this.cached = mode && token ? { mode, token } : null;
    return this.cached ?? undefined;
  }

  private async loadSession(): Promise<void> {
    const raw = await this.ctx.secrets.get(SESSION_SECRET);
    let s: SessionTokens | undefined;
    try {
      s = raw ? (JSON.parse(raw) as SessionTokens) : undefined;
    } catch {
      s = undefined;
    }
    if (!s?.accessToken) {
      const legacy = await this.ctx.secrets.get(LEGACY_SECRET);
      s = legacy ? { accessToken: legacy, expiresAt: Number.MAX_SAFE_INTEGER } : undefined;
    }
    this.session = s;
    this.cached = s ? { mode: "account", token: s.accessToken } : null;
  }

  /**
   * Rotate the account session (single flight per window). Another window may already have rotated it: then the
   * stored pair is newer than ours and is used as is. Returns false when the user must sign in again or offline.
   */
  refresh(force: boolean): Promise<boolean> {
    this.refreshing ??= this.doRefresh(force).finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async doRefresh(force: boolean): Promise<boolean> {
    const mine = this.session?.refreshToken;
    await this.loadSession();
    const s = this.session;
    if (!s?.refreshToken) return false; // legacy token: can't be refreshed
    if (s.refreshToken !== mine && s.expiresAt - Date.now() > REFRESH_EARLY_MS) return true; // another window did it
    if (!force && s.expiresAt - Date.now() > REFRESH_EARLY_MS) return true;
    const r = await this.client.refreshSession(s.refreshToken);
    if (r.session) {
      await this.storeSession(r.session);
      return true;
    }
    if (r.error === "revoked") void this.handleUnauthorized("account", r.code);
    return false;
  }

  private async storeSession(s: SessionTokens): Promise<void> {
    this.session = s;
    this.cached = { mode: "account", token: s.accessToken };
    await this.ctx.secrets.store(SESSION_SECRET, JSON.stringify(s));
  }

  async isSignedIn(): Promise<boolean> {
    return !!(await this.credential());
  }

  private async setCredential(mode: Mode, token: string | SessionTokens, userName?: string): Promise<void> {
    if (typeof token === "string") {
      await this.ctx.secrets.store(API_KEY_SECRET, token);
      this.cached = { mode, token };
    } else {
      await this.ctx.secrets.delete(LEGACY_SECRET);
      await this.storeSession(token);
    }
    await this.ctx.globalState.update(MODE_KEY, mode);
    await this.ctx.globalState.update(USER_KEY, userName);
    this.emitter.fire();
  }

  // ------------------------------------------------------------------ Hooshi account (device flow, billed from the subscription)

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
          if (r.session) {
            await this.setCredential("account", r.session, r.userName);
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
      void vscode.window.showInformationMessage(`به هوشی متصل شدید${this.userName ? ` (${this.userName})` : ""}. 🎉 مصرف از سقف ۵ ساعته و هفتگی اشتراک شما حساب می‌شود.`);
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
        if (open) void vscode.env.openExternal(vscode.Uri.parse(billingUrl("apikey")));
      } else {
        void vscode.window.showInformationMessage(`کلید API ذخیره شد. موجودی: ${Math.round(b.balance).toLocaleString("fa-IR")} تومان`);
      }
      return true;
    } catch (e) {
      if (e instanceof HooshiError && e.status === 402) {
        // valid key, empty wallet
        await this.setCredential("apikey", key.trim());
        const open = await vscode.window.showWarningMessage("کلید ذخیره شد، ولی موجودی کیف پول API کافی نیست.", "شارژ کیف پول");
        if (open) void vscode.env.openExternal(vscode.Uri.parse(billingUrl("apikey")));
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
    for (const k of SECRETS) await this.ctx.secrets.delete(k);
    await this.ctx.globalState.update(MODE_KEY, undefined);
    await this.ctx.globalState.update(USER_KEY, undefined);
    this.cached = null;
    this.session = undefined;
    this.emitter.fire();
    if (!silent) void vscode.window.showInformationMessage("از حساب هوشی خارج شدید.");
  }

  async switchMode(): Promise<void> {
    const pick = await vscode.window.showQuickPick(
      [
        { label: "$(account) ورود با حساب هوشی", description: "استفاده از اشتراک (سقف ۵ ساعته و هفتگی پلن)", mode: "account" as Mode },
        { label: "$(key) استفاده با کلید API", description: "پرداخت به‌ازای مصرف از کیف پول API (کلید hk-…)", mode: "apikey" as Mode },
      ],
      { title: "روش اتصال به هوشی" },
    );
    if (!pick) return;
    if (pick.mode === "account") await this.signInWithAccount();
    else await this.signInWithApiKey();
  }

  private unauthorizedShown = false;

  private async handleUnauthorized(mode: Mode, code?: string): Promise<void> {
    if (mode === "apikey") await this.ctx.secrets.delete(API_KEY_SECRET);
    else for (const k of [SESSION_SECRET, LEGACY_SECRET]) await this.ctx.secrets.delete(k);
    this.cached = null;
    this.session = undefined;
    this.emitter.fire();
    if (this.unauthorizedShown) return; // several requests fail at once: one prompt
    this.unauthorizedShown = true;
    const reason: Record<string, string> = {
      device_mismatch: "اتصال VS Code لغو شد: نشست روی دستگاه دیگری استفاده شده بود.",
      refresh_token_reused: "اتصال VS Code لغو شد: همین نشست هم‌زمان در جای دیگری هم استفاده شده بود.",
      session_revoked: "اتصال VS Code به حساب هوشی لغو شده است.",
      upgrade_required: "این نسخهٔ افزونه دیگر پشتیبانی نمی‌شود؛ افزونه را به‌روزرسانی کنید و دوباره وارد شوید.",
    };
    const choice = await Promise.resolve(vscode.window.showWarningMessage(
      mode === "apikey" ? "کلید API هوشی نامعتبر است." : (code && reason[code]) || "اتصال VS Code به حساب هوشی لغو شده یا منقضی شده است.",
      mode === "apikey" ? "وارد کردن کلید جدید" : "ورود دوباره",
    )).finally(() => (this.unauthorizedShown = false));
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
