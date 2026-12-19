import * as vscode from "vscode";
import { AuthManager } from "./auth";
import { ChatViewProvider } from "./chatView";
import { billingUrl, config } from "./config";
import { ModelStore } from "./models";

export class StatusBar implements vscode.Disposable {
  private readonly model = vscode.window.createStatusBarItem("hooshi.model", vscode.StatusBarAlignment.Right, 100);
  private readonly account = vscode.window.createStatusBarItem("hooshi.account", vscode.StatusBarAlignment.Right, 99);
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly auth: AuthManager, private readonly models: ModelStore, private readonly chat?: ChatViewProvider) {
    this.model.name = "هوشی — مدل";
    this.account.name = "هوشی — اشتراک / کیف پول API";
    this.disposables = [
      this.model,
      this.account,
      auth.onDidChange(() => void this.update()),
      models.onDidChange(() => void this.update()),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("hooshi") && void this.update()),
    ];
    if (chat) this.disposables.push(chat.onDidChangeUpdate(() => void this.update()));
    void this.update();
  }

  private async update(): Promise<void> {
    const signedIn = await this.auth.isSignedIn();
    const upd = this.chat?.hasPendingUpdate;
    const updIcon = upd ? " $(arrow-circle-up)" : "";
    const updLine = upd ? `\nنسخهٔ جدید ${upd.version} آمادهٔ نصب است.` : "";
    if (!signedIn) {
      this.model.text = `$(sparkle) هوشی: ورود${updIcon}`;
      this.model.tooltip = `اتصال VS Code به حساب هوشی${updLine}`;
      this.model.command = upd ? "hooshi.checkForUpdates" : "hooshi.switchMode";
      this.model.show();
      this.account.hide();
      return;
    }
    const inline = config.inline.enabled() ? " $(lightbulb-autofix)" : "";
    this.model.text = `$(sparkle) هوشی: ${this.models.displayName()}${inline}${updIcon}`;
    this.model.tooltip = `مدل فعلی: ${this.models.current}\nبرای تغییر کلیک کنید.${inline ? "\nتکمیل خودکار روشن است." : ""}${updLine}`;
    this.model.command = "hooshi.selectModel";
    this.model.show();
    const acc = this.models.account;
    if (acc) {
      const sub = acc.billing === "subscription";
      this.account.text = `${acc.low ? "$(warning)" : sub ? "$(pulse)" : "$(credit-card)"} ${acc.label}`;
      const tip = new vscode.MarkdownString(undefined, true);
      if (sub) {
        tip.appendText(`${acc.detail ?? acc.label}\n`);
        if (acc.low) tip.appendMarkdown("\n$(warning) **سقف مصرف پلن نزدیک به پر شدن است.**\n");
        tip.appendText("\nحساب هوشی · مصرف از اشتراک (همان سقف‌های وب‌اپ).\n");
        tip.appendMarkdown(`\n[ارتقای پلن](${billingUrl("account")}) · [به‌روزرسانی](command:hooshi.refreshAccount)`);
      } else {
        tip.appendText(`موجودی کیف پول API: ${acc.label}\n`);
        if (acc.low) tip.appendMarkdown("\n$(warning) **موجودی کم است.** برای ادامهٔ استفاده، کیف پول API را شارژ کنید.\n");
        tip.appendText("\nکلید API · هزینه با قیمت API از کیف پول کم می‌شود.\n");
        tip.appendMarkdown(`\n[شارژ کیف پول API](${billingUrl("apikey")}) · [به‌روزرسانی](command:hooshi.refreshAccount)`);
      }
      tip.isTrusted = { enabledCommands: ["hooshi.refreshAccount"] };
      this.account.tooltip = tip;
      this.account.backgroundColor = acc.low ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
      this.account.command = "hooshi.refreshAccount";
      this.account.show();
    } else {
      this.account.hide();
    }
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}
