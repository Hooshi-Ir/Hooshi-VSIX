import * as vscode from "vscode";

export const DIFF_SCHEME = "hooshi-proposed";

interface Pending {
  target: vscode.Uri;
  range: vscode.Range;
  newText: string;
  version: number;
  proposed: vscode.Uri;
  /** the diff tab has been observed open (so its disappearance means the user closed it) */
  seen?: boolean;
}

/** A proposal from the agent: the caller applies the change itself once `decision` resolves to true. */
interface Review {
  proposed: vscode.Uri;
  target: vscode.Uri;
  settle: (accepted: boolean) => void;
  seen?: boolean;
}

export interface ReviewHandle {
  /** true = accepted (diff tab button, notification-free); false = rejected or tab closed */
  decision: Promise<boolean>;
  /** settle from elsewhere (e.g. the chat's Accept/Reject buttons) and close the diff tab */
  settle(accepted: boolean): void;
}

/**
 * Shows model output as a diff against the real file and applies it only after the user accepts.
 * The proposed side is a read-only virtual document.
 */
export class DiffManager implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly contents = new Map<string, string>();
  private readonly pending = new Map<string, Pending>();
  private readonly reviews = new Map<string, Review>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private seq = 0;
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, this),
      vscode.window.tabGroups.onDidChangeTabs(() => this.cleanup()),
    );
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? "";
  }

  /** Open a diff of `doc` with `range` replaced by `newText`. */
  async preview(doc: vscode.TextDocument, range: vscode.Range, newText: string, title?: string): Promise<void> {
    const full = doc.getText();
    const proposedText = full.slice(0, doc.offsetAt(range.start)) + newText + full.slice(doc.offsetAt(range.end));
    const name = doc.uri.path.split("/").pop() || "untitled";
    const proposed = vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${++this.seq}/${name}`, query: doc.uri.toString() });
    this.contents.set(proposed.toString(), proposedText);
    this.pending.set(proposed.toString(), { target: doc.uri, range, newText, version: doc.version, proposed });
    await vscode.commands.executeCommand("vscode.diff", doc.uri, proposed, title ?? `هوشی: ${name} ↔ پیشنهاد`, { preview: false });
    await this.updateContext();

    void vscode.window.showInformationMessage(`تغییرات پیشنهادی هوشی برای ${name}`, "پذیرفتن", "رد").then((c) => {
      if (c === "پذیرفتن") void this.accept(proposed);
      else if (c === "رد") void this.reject(proposed);
    });
  }

  /**
   * Agent edit review: diff of the current file (or an empty document for new files) against `proposedText`.
   * Accept/Reject come from the editor-title buttons, from the returned handle, or closing the tab (= reject).
   */
  async review(target: vscode.Uri, exists: boolean, proposedText: string, title: string): Promise<ReviewHandle> {
    const name = target.path.split("/").pop() || "untitled";
    const n = ++this.seq;
    const proposed = vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${n}/${name}`, query: target.toString() });
    const left = exists ? target : vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${n}/empty/${name}` });
    this.contents.set(proposed.toString(), proposedText);
    if (!exists) this.contents.set(left.toString(), "");
    let settle!: (accepted: boolean) => void;
    const decision = new Promise<boolean>((resolve) => {
      settle = (accepted) => {
        if (!this.reviews.has(proposed.toString())) return;
        this.reviews.delete(proposed.toString());
        resolve(accepted);
        void this.closeTabs(proposed).then(() => {
          this.contents.delete(proposed.toString());
          this.contents.delete(left.toString());
          return this.updateContext();
        });
      };
    });
    this.reviews.set(proposed.toString(), { proposed, target, settle });
    await vscode.commands.executeCommand("vscode.diff", left, proposed, title, { preview: false, preserveFocus: true });
    await this.updateContext();
    return { decision, settle };
  }

  private resolveReview(arg?: vscode.Uri): Review | undefined {
    if (arg && this.reviews.has(arg.toString())) return this.reviews.get(arg.toString());
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (input instanceof vscode.TabInputTextDiff && this.reviews.has(input.modified.toString())) return this.reviews.get(input.modified.toString());
    return undefined;
  }

  private async closeTabs(proposed: vscode.Uri): Promise<void> {
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === proposed.toString());
    if (tabs.length) await vscode.window.tabGroups.close(tabs).then(undefined, () => undefined);
  }

  private resolve(arg?: vscode.Uri): Pending | undefined {
    if (arg && this.pending.has(arg.toString())) return this.pending.get(arg.toString());
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (input instanceof vscode.TabInputTextDiff && this.pending.has(input.modified.toString())) return this.pending.get(input.modified.toString());
    return [...this.pending.values()].pop();
  }

  async accept(arg?: vscode.Uri): Promise<void> {
    const r = this.resolveReview(arg);
    if (r) return r.settle(true);
    const p = this.resolve(arg);
    if (!p) return;
    const doc = await vscode.workspace.openTextDocument(p.target);
    if (doc.version !== p.version) {
      const go = await vscode.window.showWarningMessage("فایل پس از ساخت پیشنهاد تغییر کرده است. باز هم اعمال شود؟", "اعمال", "انصراف");
      if (go !== "اعمال") return;
    }
    const edit = new vscode.WorkspaceEdit();
    edit.replace(p.target, p.range, p.newText);
    const ok = await vscode.workspace.applyEdit(edit);
    await this.close(p);
    if (ok) {
      const editor = await vscode.window.showTextDocument(doc, { preview: false });
      const end = doc.positionAt(doc.offsetAt(p.range.start) + p.newText.length);
      editor.selection = new vscode.Selection(p.range.start, end);
      editor.revealRange(new vscode.Range(p.range.start, end));
    } else {
      void vscode.window.showErrorMessage("اعمال تغییرات ناموفق بود.");
    }
  }

  async reject(arg?: vscode.Uri): Promise<void> {
    const r = this.resolveReview(arg);
    if (r) return r.settle(false);
    const p = this.resolve(arg);
    if (p) await this.close(p);
  }

  private async close(p: Pending): Promise<void> {
    this.pending.delete(p.proposed.toString());
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === p.proposed.toString());
    if (tabs.length) await vscode.window.tabGroups.close(tabs);
    this.contents.delete(p.proposed.toString());
    await this.updateContext();
  }

  /** Forget proposals whose diff tab was closed manually. */
  private cleanup(): void {
    const open = new Set(
      vscode.window.tabGroups.all.flatMap((g) => g.tabs).flatMap((t) => (t.input instanceof vscode.TabInputTextDiff ? [t.input.modified.toString()] : [])),
    );
    for (const [key, p] of [...this.pending]) {
      if (open.has(key)) p.seen = true;
      else if (p.seen) {
        this.pending.delete(key);
        this.contents.delete(key);
      }
    }
    for (const [key, r] of [...this.reviews]) {
      if (open.has(key)) r.seen = true;
      else if (r.seen) r.settle(false); // diff tab closed by the user = reject
    }
    void this.updateContext();
  }

  private updateContext(): Thenable<unknown> {
    return vscode.commands.executeCommand("setContext", "hooshi.diffActive", this.pending.size + this.reviews.size > 0);
  }

  dispose(): void {
    for (const r of [...this.reviews.values()]) r.settle(false);
    this.disposables.forEach((d) => d.dispose());
    this.changed.dispose();
  }
}
