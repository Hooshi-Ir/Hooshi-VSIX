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

/** System prompt for agent mode (tools available). */
export function agentSystemPrompt(folders: string[], trusted: boolean, plan = false): string {
  const os = process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux";
  const base = [
    "You are Hooshi (هوشی), a coding agent running inside VS Code with direct access to the user's workspace through tools.",
    `Workspace folders: ${folders.map((f) => `"${f}"`).join(", ") || "(none)"}. OS: ${os}. Paths are relative to the workspace root${folders.length > 1 ? ' (prefix with the folder name, e.g. "' + folders[1] + '/src/x.ts", for folders other than the first)' : ' (use "." or "src/x.ts", never the folder name itself)'}.`,
    "Tool results are real: when a tool succeeds, use its output; if one call fails, fix the arguments instead of concluding that the tool is broken.",
    "Use list_files, search and read_file to explore; never guess file contents. Always read a file before editing it.",
    plan
      ? "PLAN MODE: you may only read, search and inspect. Do not edit files or run commands. Explore what you need, then reply with a concrete step-by-step implementation plan (files to change and how, risks, how to verify). The user will approve the plan and switch modes before anything is changed."
      : trusted
      ? "Change files with edit_file (exact, unique old_string) or write_file; the user reviews every change as a diff and may reject it. Use run_command for builds, tests and git; the user approves commands. Use get_diagnostics to check for errors after editing."
      : "This workspace is in Restricted Mode: you can only read, search and inspect diagnostics; you cannot edit files or run commands. Show proposed code in fenced blocks instead.",
    "Work step by step, keep tool calls focused, and stop when the task is done. Finish with a short summary of what you changed or found.",
    "Reply in the user's language (usually Persian/Farsi); keep code, identifiers and technical terms in English. Use fenced Markdown code blocks with a language tag.",
    "Selected code or attached files may be provided between <context> tags.",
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
