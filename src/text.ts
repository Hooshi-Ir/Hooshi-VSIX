// Pure text helpers (no vscode dependency, unit-tested in test/).

/** Longest backtick run + 1 so nested fences never break the block. */
export function fence(code: string, lang = ""): string {
  const ticks = "`".repeat(Math.max(3, (code.match(/`+/g) ?? []).reduce((m, s) => Math.max(m, s.length + 1), 3)));
  return `${ticks}${lang}\n${code}\n${ticks}`;
}

/** Remove a wrapping ``` block that models often add even when told not to. */
export function stripFences(text: string): string {
  const t = text.replace(/^\s*\n/, "").replace(/\s+$/, "");
  const m = t.match(/^(`{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/);
  if (m) return m[2];
  // a single opening fence without closing (truncated output)
  const open = t.match(/^`{3,}[^\n]*\n([\s\S]*)$/);
  return open ? open[1].replace(/\n`{3,}\s*$/, "") : t;
}


const MAX_LINES = 16;

/** Strip fences, echoed line prefix and overlap with the code after the cursor. */
export function clean(raw: string, linePrefix: string, suffix: string): string {
  let t = stripFences(raw.replace(/<\/?(CURSOR|PREFIX|SUFFIX)>/g, ""));
  const trimmedPrefix = linePrefix.trimStart();
  if (trimmedPrefix && t.trimStart().startsWith(trimmedPrefix)) t = t.trimStart().slice(trimmedPrefix.length);
  const lines = t.split("\n");
  if (lines.length > MAX_LINES) t = lines.slice(0, MAX_LINES).join("\n");
  // model repeated text that already follows the cursor
  const restOfLine = suffix.split("\n")[0];
  if (restOfLine.trim() && t.endsWith(restOfLine)) t = t.slice(0, -restOfLine.length);
  const nextLine = suffix.split("\n").slice(restOfLine.trim() ? 1 : 0).find((l) => l.trim())?.trim();
  if (nextLine) {
    const out = t.split("\n");
    if (out.length > 1 && out[out.length - 1].trim() === nextLine) out.pop();
    t = out.join("\n");
  }
  return t.replace(/\s+$/, (ws) => (ws.includes("\n") ? "" : ws));
}
