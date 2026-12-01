import * as vscode from "vscode";
import { config } from "./config";
import { fence } from "./text";

export { fence, stripFences } from "./text";

export function systemPrompt(): string {
  const base = [
    "You are Hooshi (هوشی), an expert pair-programmer inside VS Code.",
    "Reply in the user's language (usually Persian/Farsi); keep code, identifiers and technical terms in English.",
    "Be concise and practical. Put code in fenced Markdown blocks with a language tag.",
    "When you change existing code, show the complete updated function/block so it can be applied directly.",
    "Workspace context (selected code, files) is provided between <context> tags; never claim to have run code.",
  ].join("\n");
  const extra = config.systemPrompt().trim();
  return extra ? `${base}\n\nAdditional instructions from the user:\n${extra}` : base;
}

export function relPath(uri: vscode.Uri): string {
  return vscode.workspace.asRelativePath(uri, false);
}

export function codeBlockFor(doc: vscode.TextDocument, range?: vscode.Range, maxChars = 60_000): string {
  const text = range ? doc.getText(range) : doc.getText();
  const where = range && !range.isEmpty ? `${relPath(doc.uri)} (lines ${range.start.line + 1}-${range.end.line + 1})` : relPath(doc.uri);
  const cut = text.length > maxChars ? text.slice(0, maxChars) + `\n… [truncated: ${text.length - maxChars} more characters]` : text;
  return `File: ${where}\n${fence(cut, doc.languageId)}`;
}
