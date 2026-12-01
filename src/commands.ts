import * as vscode from "vscode";
import { AuthManager } from "./auth";
import { ChatViewProvider } from "./chatView";
import { DiffManager } from "./diff";
import { ModelStore, showHooshiError } from "./models";
import { codeBlockFor, relPath, stripFences, systemPrompt } from "./prompts";

/** Editor actions that send the selection (or whole file) to the chat with a ready-made prompt. */
export const EDITOR_ACTIONS: Record<string, { label: string; prompt: string }> = {
  "hooshi.explain": { label: "توضیح کد", prompt: "این کد را به فارسی و قدم‌به‌قدم توضیح بده: چه کاری انجام می‌دهد، چطور کار می‌کند و نکات مهم یا خطرناکش چیست." },
  "hooshi.refactor": { label: "بازنویسی", prompt: "این کد را برای خوانایی و نگهداری بهتر بازنویسی (refactor) کن، بدون تغییر رفتار. نسخهٔ کامل بازنویسی‌شده را بده و تغییرات را کوتاه توضیح بده." },
  "hooshi.fix": { label: "رفع باگ", prompt: "باگ‌ها، خطاهای منطقی، حالت‌های مرزی و مشکلات امنیتی این کد را پیدا کن. هر مشکل را کوتاه توضیح بده و نسخهٔ اصلاح‌شدهٔ کامل را بده." },
  "hooshi.tests": { label: "نوشتن تست", prompt: "برای این کد تست واحد کامل بنویس (با فریم‌ورک تست رایج همین زبان/پروژه)، شامل حالت‌های عادی، مرزی و خطا." },
  "hooshi.docs": { label: "مستندسازی", prompt: "به این کد مستندات و توضیحات مناسب (docstring/JSDoc/PHPDoc… مطابق زبان) اضافه کن. نسخهٔ کامل کد مستندشده را بده؛ منطق را تغییر نده." },
  "hooshi.optimize": { label: "بهینه‌سازی", prompt: "این کد را از نظر کارایی (سرعت، حافظه، تعداد درخواست‌ها) بررسی و بهینه کن. نسخهٔ بهینه را بده و دلیل هر تغییر را توضیح بده." },
};

export function registerEditorCommands(ctx: vscode.ExtensionContext, chat: ChatViewProvider): void {
  for (const [id, action] of Object.entries(EDITOR_ACTIONS)) {
    ctx.subscriptions.push(
      vscode.commands.registerCommand(id, async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          void vscode.window.showWarningMessage("ابتدا یک فایل باز کنید و کدی را انتخاب کنید.");
          return;
        }
        const sel = editor.selection.isEmpty ? undefined : editor.selection;
        const name = editor.document.uri.path.split("/").pop() ?? "";
        const label = sel ? `${name}:${sel.start.line + 1}-${sel.end.line + 1}` : name;
        await chat.ask(`${action.label}: ${label}`, `${action.prompt}\n\n${codeBlockFor(editor.document, sel)}`, label);
      }),
    );
  }
  ctx.subscriptions.push(
    vscode.commands.registerCommand("hooshi.addSelectionToChat", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) return;
      await chat.prefill(codeBlockFor(editor.document, editor.selection) + "\n\n");
    }),
  );
}

/** "Edit with instruction": rewrite the selection (or whole file) and show a diff to accept/reject. */
export async function editWithInstruction(auth: AuthManager, models: ModelStore, diff: DiffManager): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showWarningMessage("ابتدا یک فایل باز کنید.");
    return;
  }
  const cred = await auth.credential();
  if (!cred) {
    await showHooshiError(Object.assign(new Error("ابتدا وارد حساب هوشی شوید."), { action: "signin", code: "not_signed_in" }), auth);
    return;
  }
  const doc = editor.document;
  const whole = editor.selection.isEmpty;
  // expand a partial-line selection to whole lines so indentation stays consistent
  const range = whole
    ? new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length))
    : new vscode.Range(editor.selection.start.with({ character: 0 }), editor.selection.end.character === 0 && editor.selection.end.line > editor.selection.start.line ? editor.selection.end : doc.lineAt(editor.selection.end.line).range.end);
  const original = doc.getText(range);
  if (original.length > 120_000) {
    void vscode.window.showWarningMessage("متن انتخاب‌شده برای ویرایش خیلی بزرگ است؛ بخش کوچک‌تری را انتخاب کنید.");
    return;
  }
  const instruction = await vscode.window.showInputBox({
    title: `هوشی: ویرایش ${whole ? "کل فایل" : "متن انتخاب‌شده"} — ${models.displayName()}`,
    prompt: "چه تغییری می‌خواهید؟",
    placeHolder: "مثلاً: مدیریت خطا اضافه کن / به async تبدیل کن / متغیرها را خواناتر نام‌گذاری کن",
    ignoreFocusOut: true,
  });
  if (!instruction?.trim()) return;

  const before = doc.getText(new vscode.Range(new vscode.Position(Math.max(0, range.start.line - 30), 0), range.start));
  const after = doc.getText(new vscode.Range(range.end, doc.lineAt(Math.min(doc.lineCount - 1, range.end.line + 30)).range.end));
  const user = [
    `File: ${relPath(doc.uri)} (language: ${doc.languageId})`,
    whole ? "" : `Code before the part to edit (context only, do not output):\n<before>\n${before}\n</before>\nCode after (context only, do not output):\n<after>\n${after}\n</after>\n`,
    `Part to rewrite:\n<code>\n${original}\n</code>`,
    `Instruction: ${instruction}`,
    "Return ONLY the full rewritten replacement for <code> — no explanations, no Markdown fences. Preserve the original indentation style and anything the instruction does not ask to change.",
  ].join("\n");

  const controller = new AbortController();
  try {
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `هوشی در حال ویرایش با ${models.displayName()}…`, cancellable: true },
      (_p, token) => {
        token.onCancellationRequested(() => controller.abort());
        return auth.client.chatStream(
          cred.mode,
          {
            model: models.current,
            messages: [
              { role: "system", content: `${systemPrompt()}\n\nYou are now in code-edit mode: output only code, never prose or fences.` },
              { role: "user", content: user },
            ],
            temperature: 0.1,
            signal: controller.signal,
          },
          () => undefined,
        );
      },
    );
    let text = stripFences(result.content);
    if (!text.trim()) {
      void vscode.window.showWarningMessage("مدل پاسخی برنگرداند.");
      return;
    }
    if (original.endsWith("\n") && !text.endsWith("\n")) text += "\n";
    if (text === original) {
      void vscode.window.showInformationMessage("مدل تغییری پیشنهاد نکرد.");
      return;
    }
    await diff.preview(doc, range, text, `هوشی: ${instruction.slice(0, 40)}`);
    void models.refreshAccount();
  } catch (e) {
    await showHooshiError(e, auth);
  }
}
