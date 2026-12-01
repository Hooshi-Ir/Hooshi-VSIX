import * as vscode from "vscode";
import { AuthManager } from "./auth";
import { config } from "./config";
import { ModelStore } from "./models";

export class StatusBar implements vscode.Disposable {
  private readonly model = vscode.window.createStatusBarItem("hooshi.model", vscode.StatusBarAlignment.Right, 100);
  private readonly account = vscode.window.createStatusBarItem("hooshi.account", vscode.StatusBarAlignment.Right, 99);
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly auth: AuthManager, private readonly models: ModelStore) {
    this.model.name = "هوشی — مدل";
    this.account.name = "هوشی — اعتبار";
    this.disposables = [
      this.model,
      this.account,
      auth.onDidChange(() => void this.update()),
      models.onDidChange(() => void this.update()),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("hooshi") && void this.update()),
    ];
    void this.update();
  }

  private async update(): Promise<void> {
    const signedIn = await this.auth.isSignedIn();
    if (!signedIn) {
      this.model.text = "$(sparkle) هوشی: ورود";
      this.model.tooltip = "اتصال VS Code به حساب هوشی";
      this.model.command = "hooshi.switchMode";
      this.model.show();
      this.account.hide();
      return;
    }
    const inline = config.inline.enabled() ? " $(lightbulb-autofix)" : "";
    this.model.text = `$(sparkle) هوشی: ${this.models.displayName()}${inline}`;
    this.model.tooltip = `مدل فعلی: ${this.models.current}\nبرای تغییر کلیک کنید.${inline ? "\nتکمیل خودکار روشن است." : ""}`;
    this.model.command = "hooshi.selectModel";
    this.model.show();
    if (this.models.account) {
      this.account.text = `$(credit-card) ${this.models.account.label}`;
      this.account.tooltip = `${this.models.account.detail ?? ""}\n${this.auth.mode === "apikey" ? "کلید API" : "اشتراک هوشی"} · کلیک برای به‌روزرسانی`;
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
