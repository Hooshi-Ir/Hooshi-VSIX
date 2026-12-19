import * as vscode from "vscode";
import { AuthManager } from "./auth";
import { ChatViewProvider, PANEL_VIEW_TYPE } from "./chatView";
import { editWithInstruction, registerEditorCommands } from "./commands";
import { generateCommitMessage } from "./commit";
import { DiffManager } from "./diff";
import { InlineProvider } from "./inline";
import { ModelStore } from "./models";
import { StatusBar } from "./statusBar";

export function activate(ctx: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel("Hooshi");
  const auth = new AuthManager(ctx);
  auth.client.logger = (line) => log.appendLine(line);
  const models = new ModelStore(ctx, auth);
  const diff = new DiffManager();
  const chat = new ChatViewProvider(ctx, auth, models, diff, log);
  ctx.subscriptions.push(log, auth, models, diff, chat, new StatusBar(auth, models, chat));

  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, chat, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewPanelSerializer(PANEL_VIEW_TYPE, chat),
    vscode.commands.registerCommand("hooshi.openInEditor", () => chat.openInEditor()),
    vscode.commands.registerCommand("hooshi.showUsage", () => chat.showUsage()),
    vscode.commands.registerCommand("hooshi.compact", () => chat.compactFromCommand()),
    vscode.commands.registerCommand("hooshi.checkForUpdates", () => chat.checkForUpdates(true)),
    vscode.languages.registerInlineCompletionItemProvider({ pattern: "**" }, new InlineProvider(auth, log)),
    auth.onDidChange(() => void models.refresh()),

    vscode.commands.registerCommand("hooshi.signIn", async () => {
      if (await auth.signInWithAccount()) await models.refresh();
    }),
    vscode.commands.registerCommand("hooshi.useApiKey", async () => {
      if (await auth.signInWithApiKey()) await models.refresh();
    }),
    vscode.commands.registerCommand("hooshi.signOut", () => auth.signOut()),
    vscode.commands.registerCommand("hooshi.switchMode", () => auth.switchMode()),
    vscode.commands.registerCommand("hooshi.selectModel", () => models.selectInteractive()),
    vscode.commands.registerCommand("hooshi.refreshAccount", () => models.refresh()),
    vscode.commands.registerCommand("hooshi.openChat", () => chat.reveal()),
    vscode.commands.registerCommand("hooshi.newChat", () => chat.newChat()),
    vscode.commands.registerCommand("hooshi.showHistory", () => chat.showHistory()),
    vscode.commands.registerCommand("hooshi.addFileToChat", async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
      const list = uris?.length ? uris : uri ? [uri] : vscode.window.activeTextEditor ? [vscode.window.activeTextEditor.document.uri] : [];
      if (list.length) await chat.attachUris(list);
    }),
    vscode.commands.registerCommand("hooshi.editWithInstruction", () => editWithInstruction(auth, models, diff)),
    vscode.commands.registerCommand("hooshi.generateCommitMessage", (scm?: { rootUri?: vscode.Uri }) => generateCommitMessage(auth, models, scm)),
    vscode.commands.registerCommand("hooshi.acceptDiff", (uri?: vscode.Uri) => diff.accept(uri)),
    vscode.commands.registerCommand("hooshi.rejectDiff", (uri?: vscode.Uri) => diff.reject(uri)),
    vscode.commands.registerCommand("hooshi.toggleInlineCompletions", async () => {
      const cfg = vscode.workspace.getConfiguration("hooshi");
      const next = !cfg.get<boolean>("inlineCompletions.enabled");
      await cfg.update("inlineCompletions.enabled", next, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(next ? auth.mode === "apikey" ? "تکمیل خودکار هوشی روشن شد (هزینهٔ هر پیشنهاد از کیف پول API کم می‌شود)." : "تکمیل خودکار هوشی روشن شد (از سقف مصرف اشتراک شما کم می‌کند)." : "تکمیل خودکار هوشی خاموش شد.");
    }),
  );
  registerEditorCommands(ctx, chat);

  void models.refresh();
}

export function deactivate(): void {}
