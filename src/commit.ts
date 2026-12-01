import * as vscode from "vscode";
import { AuthManager } from "./auth";
import { ModelStore, showHooshiError } from "./models";
import { stripFences } from "./prompts";

// Minimal subset of the built-in git extension API (vscode.git, API v1).
interface GitRepository {
  rootUri: vscode.Uri;
  inputBox: { value: string };
  diff(cached?: boolean): Promise<string>;
}
interface GitAPI {
  repositories: GitRepository[];
}

const MAX_DIFF = 40_000;

export async function generateCommitMessage(auth: AuthManager, models: ModelStore, scm?: { rootUri?: vscode.Uri }): Promise<void> {
  const ext = vscode.extensions.getExtension<{ getAPI(v: 1): GitAPI }>("vscode.git");
  if (!ext) {
    void vscode.window.showErrorMessage("افزونهٔ Git داخلی VS Code فعال نیست.");
    return;
  }
  const git = (ext.isActive ? ext.exports : await ext.activate()).getAPI(1);
  const repo =
    git.repositories.find((r) => scm?.rootUri && r.rootUri.toString() === scm.rootUri.toString()) ??
    (git.repositories.length === 1 ? git.repositories[0] : undefined) ??
    (await pickRepo(git.repositories));
  if (!repo) {
    void vscode.window.showWarningMessage("مخزن Git پیدا نشد.");
    return;
  }
  const cred = await auth.credential();
  if (!cred) {
    await showHooshiError(Object.assign(new Error("ابتدا وارد حساب هوشی شوید."), { action: "signin", code: "not_signed_in" }), auth);
    return;
  }

  let diff = await repo.diff(true);
  let staged = true;
  if (!diff.trim()) {
    diff = await repo.diff(false);
    staged = false;
  }
  if (!diff.trim()) {
    void vscode.window.showInformationMessage("تغییری برای کامیت وجود ندارد.");
    return;
  }
  if (diff.length > MAX_DIFF) diff = diff.slice(0, MAX_DIFF) + "\n… [diff truncated]";

  try {
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.SourceControl, title: "هوشی در حال نوشتن پیام کامیت…" },
      () =>
        auth.client.complete(cred.mode, {
          model: models.current,
          temperature: 0.2,
          maxTokens: 400,
          messages: [
            {
              role: "system",
              content:
                "You write git commit messages in the Conventional Commits format: `type(scope): summary` (types: feat, fix, refactor, perf, docs, test, build, ci, chore, style). " +
                "Summary in English, imperative mood, at most 72 characters. If the change is non-trivial add a blank line and a short bullet list body. " +
                "Output only the commit message, no fences or commentary.",
            },
            { role: "user", content: `${staged ? "Staged" : "Unstaged"} diff:\n${diff}` },
          ],
        }),
    );
    const msg = stripFences(r.content).trim();
    if (msg) repo.inputBox.value = msg;
    if (!staged) void vscode.window.showInformationMessage("تغییری stage نشده بود؛ پیام بر اساس همهٔ تغییرات نوشته شد.");
    void models.refreshAccount();
  } catch (e) {
    await showHooshiError(e, auth);
  }
}

async function pickRepo(repos: GitRepository[]): Promise<GitRepository | undefined> {
  if (!repos.length) return undefined;
  const p = await vscode.window.showQuickPick(repos.map((r) => ({ label: vscode.workspace.asRelativePath(r.rootUri), repo: r })), { title: "کدام مخزن؟" });
  return p?.repo;
}
