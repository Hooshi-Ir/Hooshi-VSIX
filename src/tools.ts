// Agent tools: read/search the workspace, propose edits (diff + approval), run commands (approval).
import { ChildProcess, execFile, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { ToolDefinition } from "./api";
import { truncateResult } from "./context";
import { detectOfficeKind, extractOfficeDocument, formatUntrustedDocument, MAX_DOC_BYTES, sniffPdf, sniffSvg } from "./documents";
import { sniffImage } from "./images";
import { globToRegExp, isCommandAllowed, isExcludedPath, isSecretPath, PathError, resolveInWorkspace, Resolved, WorkspaceRoot } from "./pathGuard";
import { extractPdfDocument } from "./pdf";

const LIST_CAP = 400;
const SEARCH_MATCH_CAP = 200;
const SEARCH_FILE_CAP = 5000;
const SEARCH_FILE_BYTES = 1_000_000;
const READ_MAX_BYTES = 2_000_000;
const READ_DEFAULT_LINES = 800;
const COMMAND_OUTPUT_CAP = 60_000;
const COMMAND_DEFAULT_TIMEOUT = 120_000;
const COMMAND_MAX_TIMEOUT = 600_000;

export type ToolName = "list_files" | "read_file" | "search" | "edit_file" | "write_file" | "run_command" | "get_diagnostics" | "spawn_agents";
export const WRITE_TOOLS: ToolName[] = ["edit_file", "write_file", "run_command", "spawn_agents"];

/** does this tool change the workspace? */
export const isWriteTool = (name: string): boolean => name === "edit_file" || name === "write_file";

/** One agent the model asked for: an independent task with its own context and its own model call loop. */
export interface AgentSpec {
  title: string;
  task: string;
}

export interface AgentResult {
  title: string;
  ok: boolean;
  /** what the agent reported back (its final answer, or the error) */
  output: string;
  /** how many model rounds and tool calls it used */
  rounds: number;
  steps: number;
  /** files it edited */
  files: string[];
}

export interface ApprovalRequest {
  kind: "command" | "secret";
  /** what exactly is being approved (the command line, the file path) */
  detail: string;
}

export interface EditReview {
  uri: vscode.Uri;
  display: string;
  exists: boolean;
  newText: string;
}

/** Host services a tool needs; implemented by the chat controller. */
export interface ToolHost {
  roots: WorkspaceRoot[];
  trusted: boolean;
  signal: AbortSignal;
  allowedCommands: string[];
  /** permission mode may pre-approve a command ("auto" runs every command) */
  autoApproveCommand?(command: string): boolean;
  /** ask the user (chat buttons); resolves true when allowed */
  approve(req: ApprovalRequest): Promise<boolean>;
  /** show a diff and wait for Accept/Reject (or auto-accept) */
  reviewEdit(r: EditReview): Promise<boolean>;
  /** inspect a workspace image file via VisionBridge and return transcribed text + visual details */
  inspectImage?(absPath: string, display: string): Promise<string>;
  /** run sub-agents in parallel, each with its own context; resolves when every one has finished */
  spawnAgents?(agents: AgentSpec[], signal: AbortSignal): Promise<AgentResult[]>;
}

export interface ToolOutcome {
  ok: boolean;
  /** text returned to the model */
  output: string;
}

class ToolError extends Error {}

// ------------------------------------------------------------------ definitions

const fn = (name: ToolName, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDefinition => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } },
});

/** `trusted` = workspace trust and not plan mode (write tools are offered only then). */
export function toolDefinitions(trusted: boolean): ToolDefinition[] {
  const all = [
    fn("list_files", "List files in the workspace (respects .gitignore; node_modules/.git/dist/build are excluded). Use to discover the project structure.", {
      path: { type: "string", description: "Directory relative to the workspace root, e.g. \"src\" (default: the root). Do not prefix the workspace folder's own name." },
      glob: { type: "string", description: "Optional glob filter, e.g. \"**/*.ts\" or \"src/**/*.{js,jsx}\"." },
    }),
    fn("read_file", "Read a file (text, code, PDF, DOCX/XLSX/PPTX documents, or raster images). Text/document lines are prefixed with their 1-based line number and a tab (the prefix is not part of the file). Large files are truncated; use start_line/end_line to page.", {
      path: { type: "string", description: "File path relative to the workspace root." },
      start_line: { type: "integer", description: "First line to read (1-based)." },
      end_line: { type: "integer", description: "Last line to read (inclusive)." },
    }, ["path"]),
    fn("search", "Search file contents in the workspace (like grep). Returns path:line: text matches.", {
      query: { type: "string", description: "Text or regular expression to search for." },
      is_regex: { type: "boolean", description: "Treat query as a JavaScript regular expression (default false)." },
      glob: { type: "string", description: "Optional glob to limit the files searched, e.g. \"src/**/*.ts\"." },
    }, ["query"]),
    fn("edit_file", "Replace one exact occurrence of old_string with new_string in a file. old_string must match the file exactly (including whitespace/indentation) and be unique; include surrounding lines to make it unique. Read the file first. The user reviews the change as a diff.", {
      path: { type: "string", description: "File path relative to the workspace root." },
      old_string: { type: "string", description: "Exact existing text to replace (non-empty, unique in the file)." },
      new_string: { type: "string", description: "Replacement text." },
    }, ["path", "old_string", "new_string"]),
    fn("write_file", "Create a new file or overwrite a file with the full content. Prefer edit_file for small changes to existing files. The user reviews the change as a diff.", {
      path: { type: "string", description: "File path relative to the workspace root." },
      content: { type: "string", description: "Complete file content." },
    }, ["path", "content"]),
    fn("run_command", "Run a shell command in the workspace root (non-interactive; stdin is closed) and return its exit code and output. The user may be asked to approve it.", {
      command: { type: "string", description: "The command line to run." },
      timeout_ms: { type: "integer", description: `Timeout in milliseconds (default ${COMMAND_DEFAULT_TIMEOUT}, max ${COMMAND_MAX_TIMEOUT}).` },
    }, ["command"]),
    fn("get_diagnostics", "Get compiler/linter problems (errors and warnings) reported by VS Code, for one file or the whole workspace.", {
      path: { type: "string", description: "Optional file path; omit for all files." },
    }),
    fn("spawn_agents", "Start several independent agents at once. Each one is a separate model conversation with its own fresh context, the same tools and the same workspace: it explores, edits and reports back on its own, without seeing this chat. Use it for work that splits into independent parts (one agent per module, per test file, per service). Give each agent a complete, self-contained task: it cannot ask questions. Returns each agent's final report.", {
      agents: {
        type: "array",
        description: "The agents to start. They run in parallel with excess work queued.",
        items: {
          type: "object",
          properties: {
            title: { type: "string", description: "Short name shown in the chat (a few words, e.g. \"auth tests\")." },
            task: { type: "string", description: "The complete task for this agent: what to do, where, and what to report back. Assume it knows nothing about this conversation." },
          },
          required: ["title", "task"],
          additionalProperties: false,
        },
      },
    }, ["agents"]),
  ];
  return trusted ? all : all.filter((t) => !WRITE_TOOLS.includes(t.function.name as ToolName));
}

// ------------------------------------------------------------------ helpers

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : undefined);

function openDoc(abs: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && path.resolve(d.uri.fsPath) === path.resolve(abs));
}

async function exists(abs: string): Promise<fs.Stats | undefined> {
  return fs.promises.stat(abs).catch(() => undefined);
}

/** Current text: the open (possibly unsaved) document wins over the file on disk. */
async function readText(abs: string, maxBytes = READ_MAX_BYTES): Promise<string> {
  const doc = openDoc(abs);
  if (doc) return doc.getText();
  const st = await exists(abs);
  if (!st) throw new ToolError(`File not found: ${abs}`);
  if (st.isDirectory()) throw new ToolError("This path is a directory; use list_files.");
  if (st.size > maxBytes) throw new ToolError(`File is too large (${Math.round(st.size / 1024)} KB). Use search to find the relevant part.`);
  const buf = await fs.promises.readFile(abs);
  if (buf.subarray(0, 8000).includes(0)) throw new ToolError("Binary file; not shown.");
  // TextDocument.getText() has no BOM; keep disk reads comparable with it
  return buf.toString("utf8").replace(/^\uFEFF/, "");
}

async function guardSecret(host: ToolHost, r: Resolved, verb: string): Promise<void> {
  if (!isSecretPath(r.rel)) return;
  const ok = await host.approve({ kind: "secret", detail: `${verb}: ${r.display}` });
  if (!ok) throw new ToolError(`The user denied access to ${r.display} (a potentially sensitive file). Do not try to read it another way.`);
}

/** Fallback when git is unavailable: bounded directory walk honouring simple root .gitignore patterns. */
async function walk(rootPath: string, signal: AbortSignal, cap = 20_000): Promise<string[]> {
  const ignore = await fs.promises
    .readFile(path.join(rootPath, ".gitignore"), "utf8")
    .then((t) => t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("!")))
    .catch(() => [] as string[]);
  const res = ignore.map((g) => {
    const dirOnly = g.endsWith("/");
    const pat = g.replace(/\/$/, "").replace(/^\//, "");
    return { re: globToRegExp(pat), dirOnly, anchored: g.replace(/\/$/, "").includes("/") };
  });
  const ignored = (rel: string, isDir: boolean) => res.some((r) => (!r.dirOnly || isDir) && (r.re.test(rel) || (!r.anchored && r.re.test(rel.split("/").pop() ?? ""))));
  const out: string[] = [];
  const queue = [""];
  while (queue.length && out.length < cap && !signal.aborted) {
    const dir = queue.shift()!;
    const entries = await fs.promises.readdir(path.join(rootPath, dir), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!isExcludedPath(rel) && !ignored(rel, true)) queue.push(rel);
      } else if (e.isFile() && !ignored(rel, false)) out.push(rel);
    }
  }
  return out;
}

/** Files of a workspace folder: `git ls-files` (honours .gitignore) or a directory walk as a fallback. */
async function workspaceFiles(root: WorkspaceRoot, signal: AbortSignal): Promise<string[]> {
  const git = await new Promise<string[] | undefined>((resolve) => {
    execFile("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root.fsPath, maxBuffer: 64 * 1024 * 1024, signal, windowsHide: true }, (err, out) =>
      resolve(err ? undefined : out.split("\0").filter(Boolean)),
    );
  });
  const files = git ?? (await walk(root.fsPath, signal));
  return [...new Set(files)].filter((f) => !isExcludedPath(f)).sort();
}

async function filesUnder(host: ToolHost, dir: string | undefined, glob: string | undefined): Promise<{ root: WorkspaceRoot; base: Resolved; files: string[] }> {
  const base = await resolveInWorkspace(host.roots, dir);
  const st = await exists(base.abs);
  if (!st) throw new ToolError(`Not found: ${base.display}`);
  const all = await workspaceFiles(base.root, host.signal);
  const prefix = base.rel === "." ? "" : base.rel.replace(/\/$/, "") + (st.isDirectory() ? "/" : "");
  const re = glob ? globToRegExp(glob) : undefined;
  const files = all.filter((f) => (st.isDirectory() ? f.startsWith(prefix) : f === base.rel) && (!re || re.test(f) || re.test(f.slice(prefix.length))));
  return { root: base.root, base, files };
}

const label = (host: ToolHost, root: WorkspaceRoot, rel: string) => (host.roots.length > 1 ? `${root.name}/${rel}` : rel);

// ------------------------------------------------------------------ implementations

async function listFiles(host: ToolHost, a: Record<string, unknown>): Promise<string> {
  const { root, base, files } = await filesUnder(host, str(a.path), str(a.glob));
  if (!files.length) return `No files found under ${base.display}${a.glob ? ` matching ${a.glob}` : ""}.`;
  const shown = files.slice(0, LIST_CAP).map((f) => label(host, root, f));
  const more = files.length - shown.length;
  return `${files.length} file(s) under ${base.display}:\n${shown.join("\n")}${more > 0 ? `\n… and ${more} more. Narrow the listing with path or glob.` : ""}`;
}

async function readHead(abs: string, len = 4096): Promise<Uint8Array> {
  const fh = await fs.promises.open(abs, "r");
  try {
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function readFile(host: ToolHost, a: Record<string, unknown>): Promise<string> {
  const r = await resolveInWorkspace(host.roots, str(a.path));
  await guardSecret(host, r, "read");

  let text: string | undefined;
  const open = openDoc(r.abs);
  if (!open) {
    const st = await exists(r.abs);
    if (!st) throw new ToolError(`File not found: ${r.display}`);
    if (st.isDirectory()) throw new ToolError("This path is a directory; use list_files.");
    const head = await readHead(r.abs);

    // 1. Block SVG unconditionally for security
    if (sniffSvg(r.display, head)) {
      throw new ToolError("SVG files are blocked for security reasons.");
    }

    // 2. Raster images inside the workspace → inspect via VisionBridge instead of failing with "Binary file"
    if (sniffImage(head)) {
      if (host.inspectImage) return await host.inspectImage(r.abs, r.display);
      throw new ToolError("Binary image file; visual inspection helper is unavailable in this mode.");
    }

    // 3. PDF documents
    if (sniffPdf(head) || /\.pdf$/i.test(r.abs)) {
      if (st.size > MAX_DOC_BYTES) {
        throw new ToolError(`PDF is too large (${Math.round(st.size / (1024 * 1024))} MB; limit ${Math.round(MAX_DOC_BYTES / (1024 * 1024))} MB).`);
      }
      const bytes = await fs.promises.readFile(r.abs);
      const res = await extractPdfDocument(bytes);
      if (!res.ok) throw new ToolError(res.error ?? "Failed to read PDF.");
      if (res.needsVisualFallback && (!res.text || res.text.replace(/--- Page \d+ ---|\[بدون متن قابل استخراج\]|\s+/g, "").length < 30)) {
        throw new ToolError(
          `PDF «${r.display}» appears to be scanned/image-only (${res.pages ?? "?"} pages) with no selectable text. Ask the user to attach it directly in the chat composer so Hooshi can render its pages visually.`,
        );
      }
      text = formatUntrustedDocument({
        name: r.display,
        kind: "pdf",
        pages: res.pages,
        extractedPages: res.extractedPages,
        truncated: res.truncated,
        text: res.text ?? "",
      });
    } else {
      // 4. Office documents (.docx / .xlsx / .pptx)
      const office = detectOfficeKind(r.display, head);
      if (office === "macro_office") {
        throw new ToolError("Macro-enabled Office files (.docm/.xlsm/.pptm) are blocked for security reasons.");
      }
      if (office === "legacy_office") {
        throw new ToolError("Legacy Office formats (.doc/.xls/.ppt) are not supported; convert to docx/xlsx/pptx or PDF.");
      }
      if (office) {
        if (st.size > MAX_DOC_BYTES) {
          throw new ToolError(`Document is too large (${Math.round(st.size / (1024 * 1024))} MB).`);
        }
        const bytes = await fs.promises.readFile(r.abs);
        const res = extractOfficeDocument(bytes, office);
        if (!res.ok) throw new ToolError(res.error ?? "Failed to read Office document.");
        text = formatUntrustedDocument({
          name: r.display,
          kind: office,
          pages: res.pages,
          truncated: res.truncated,
          text: res.text ?? "",
        });
      }
    }
  }

  text ??= await readText(r.abs);
  const lines = text.split(/\r?\n/);
  const start = Math.max(1, int(a.start_line) ?? 1);
  const requestedEnd = int(a.end_line);
  const end = Math.min(lines.length, requestedEnd ?? start + READ_DEFAULT_LINES - 1);
  if (start > lines.length) return `${r.display} has only ${lines.length} lines.`;
  const width = String(end).length;
  let body = "";
  let last = start - 1;
  for (let i = start; i <= end; i++) {
    const line = lines[i - 1].length > 2000 ? lines[i - 1].slice(0, 2000) + " … [line truncated]" : lines[i - 1];
    const next = `${String(i).padStart(width)}\t${line}\n`;
    if (body.length + next.length > 18_000) break;
    body += next;
    last = i;
  }
  const header = `${r.display} (lines ${start}-${last} of ${lines.length})`;
  const note = last < lines.length ? `\n[Showing lines ${start}-${last}. Call read_file with start_line=${last + 1} to continue.]` : "";
  return `${header}\n${body}${note}`;
}

async function search(host: ToolHost, a: Record<string, unknown>): Promise<string> {
  const query = str(a.query);
  if (!query) throw new ToolError("query is required.");
  let re: RegExp;
  try {
    const flags = query === query.toLowerCase() ? "i" : "";
    re = a.is_regex === true ? new RegExp(query, flags) : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
  } catch (e) {
    throw new ToolError(`Invalid regular expression: ${(e as Error).message}`);
  }
  const glob = str(a.glob);
  const out: string[] = [];
  let scanned = 0;
  let size = 0;
  let capped = false;
  outer: for (const root of host.roots) {
    const files = (await workspaceFiles(root, host.signal)).filter((f) => !isSecretPath(f) && (!glob || globToRegExp(glob).test(f)));
    for (const f of files) {
      if (host.signal.aborted) throw new ToolError("Stopped.");
      if (++scanned > SEARCH_FILE_CAP) {
        capped = true;
        break outer;
      }
      let text: string;
      try {
        text = await readText(path.join(root.fsPath, f), SEARCH_FILE_BYTES);
      } catch {
        continue;
      }
      if (!re.test(text)) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        const line = `${label(host, root, f)}:${i + 1}: ${lines[i].trim().slice(0, 300)}`;
        out.push(line);
        size += line.length;
        if (out.length >= SEARCH_MATCH_CAP || size > 18_000) {
          capped = true;
          break outer;
        }
      }
    }
  }
  if (!out.length) return `No matches for ${JSON.stringify(query)}${glob ? ` in ${glob}` : ""}.${capped ? ` (stopped after ${SEARCH_FILE_CAP} files)` : ""}`;
  return `${out.length} match(es)${capped ? " (results capped; refine the query or glob)" : ""}:\n${out.join("\n")}`;
}

async function proposeWrite(host: ToolHost, r: Resolved, original: string | undefined, next: string): Promise<string> {
  if (original === next) return `No changes: ${r.display} already has this content.`;
  const uri = vscode.Uri.file(r.abs);
  const accepted = await host.reviewEdit({ uri, display: r.display, exists: original !== undefined, newText: next });
  if (!accepted) throw new ToolError(`The user rejected the change to ${r.display}. Ask what they want instead, or try a different approach.`);
  // the file may have changed while the diff was open
  const now = (await exists(r.abs)) ? await readText(r.abs).catch(() => undefined) : undefined;
  if (now !== original) throw new ToolError(`${r.display} changed while the edit was being reviewed; read it again and redo the edit.`);
  const edit = new vscode.WorkspaceEdit();
  if (original === undefined) {
    edit.createFile(uri, { ignoreIfExists: true });
    edit.insert(uri, new vscode.Position(0, 0), next);
  } else {
    const doc = await vscode.workspace.openTextDocument(uri);
    edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), next);
  }
  if (!(await vscode.workspace.applyEdit(edit))) throw new ToolError(`VS Code could not apply the edit to ${r.display}.`);
  const doc = await vscode.workspace.openTextDocument(uri);
  await doc.save();
  const delta = next.split("\n").length - (original ?? "").split("\n").length;
  return `${original === undefined ? "Created" : "Updated"} ${r.display} (${next.split("\n").length} lines${original !== undefined ? `, ${delta >= 0 ? "+" : ""}${delta}` : ""}).`;
}

async function editFile(host: ToolHost, a: Record<string, unknown>): Promise<string> {
  const r = await resolveInWorkspace(host.roots, str(a.path));
  const oldS = str(a.old_string);
  const newS = str(a.new_string);
  if (oldS === undefined || newS === undefined) throw new ToolError("old_string and new_string are required.");
  if (!oldS) throw new ToolError("old_string is empty. To create a file use write_file.");
  await guardSecret(host, r, "edit");
  if (!(await exists(r.abs)) && !openDoc(r.abs)) throw new ToolError(`File not found: ${r.display}. Use write_file to create it.`);
  const original = await readText(r.abs);
  // tolerate CRLF files when the model sends LF
  const crlf = original.includes("\r\n") && !oldS.includes("\r\n");
  const o = crlf ? oldS.replace(/\n/g, "\r\n") : oldS;
  const n = crlf ? newS.replace(/\n/g, "\r\n") : newS;
  const count = original.split(o).length - 1;
  if (count === 0) {
    const hint = original.includes(oldS.trim()) ? " The text exists but whitespace/indentation differs; copy it exactly from read_file output (without the line-number prefix)." : " Read the file again and copy the exact text.";
    throw new ToolError(`old_string was not found in ${r.display}.${hint}`);
  }
  if (count > 1) throw new ToolError(`old_string occurs ${count} times in ${r.display}; include more surrounding lines so it matches exactly once.`);
  const i = original.indexOf(o);
  return proposeWrite(host, r, original, original.slice(0, i) + n + original.slice(i + o.length));
}

async function writeFile(host: ToolHost, a: Record<string, unknown>): Promise<string> {
  const r = await resolveInWorkspace(host.roots, str(a.path));
  const content = str(a.content);
  if (content === undefined) throw new ToolError("content is required.");
  if (r.rel === ".") throw new ToolError("path must be a file.");
  await guardSecret(host, r, "write");
  const st = await exists(r.abs);
  if (st?.isDirectory()) throw new ToolError(`${r.display} is a directory.`);
  const original = st || openDoc(r.abs) ? await readText(r.abs) : undefined;
  return proposeWrite(host, r, original, content);
}

function killTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    else process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
}

async function runCommand(host: ToolHost, a: Record<string, unknown>): Promise<{ ok: boolean; output: string }> {
  const command = str(a.command)?.trim();
  if (!command) throw new ToolError("command is required.");
  if (!host.roots.length) throw new ToolError("No workspace folder is open.");
  const allowed = isCommandAllowed(command, host.allowedCommands) || !!host.autoApproveCommand?.(command);
  if (!allowed && !(await host.approve({ kind: "command", detail: command }))) throw new ToolError("The user declined to run this command.");
  const timeout = Math.min(COMMAND_MAX_TIMEOUT, Math.max(1000, int(a.timeout_ms) ?? COMMAND_DEFAULT_TIMEOUT));
  const cwd = host.roots[0].fsPath;
  return new Promise((resolve) => {
    let out = "";
    let dropped = 0;
    const append = (b: Buffer) => {
      const s = b.toString("utf8");
      if (out.length < COMMAND_OUTPUT_CAP) out += s.slice(0, COMMAND_OUTPUT_CAP - out.length);
      else dropped += s.length;
    };
    const child = spawn(command, { cwd, shell: true, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: process.env.CI ?? "1", NO_COLOR: "1" } });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeout);
    const onAbort = () => killTree(child);
    host.signal.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const finish = (code: number | null, err?: Error) => {
      clearTimeout(timer);
      host.signal.removeEventListener("abort", onAbort);
      const status = err ? `failed to start: ${err.message}` : timedOut ? `timed out after ${timeout} ms (killed)` : host.signal.aborted ? "stopped by the user" : `exit code ${code}`;
      const text = `$ ${command}\n[${status}]\n${out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")}${dropped ? `\n… [${dropped} more characters of output dropped]` : ""}`;
      resolve({ ok: !err && !timedOut && code === 0, output: text });
    };
    child.on("error", (e) => finish(null, e));
    child.on("close", (code) => finish(code));
  });
}

async function diagnostics(host: ToolHost, a: Record<string, unknown>): Promise<string> {
  const p = str(a.path);
  let entries: [vscode.Uri, readonly vscode.Diagnostic[]][];
  if (p) {
    const r = await resolveInWorkspace(host.roots, p);
    const uri = vscode.Uri.file(r.abs);
    entries = [[uri, vscode.languages.getDiagnostics(uri)]];
  } else {
    entries = vscode.languages.getDiagnostics().filter(([u]) => u.scheme === "file" && host.roots.some((root) => !path.relative(root.fsPath, u.fsPath).startsWith("..")));
  }
  const sev = ["error", "warning", "info", "hint"];
  const rows: { s: number; line: string }[] = [];
  for (const [uri, diags] of entries) {
    const rel = vscode.workspace.asRelativePath(uri, host.roots.length > 1);
    for (const d of diags) rows.push({ s: d.severity, line: `${rel}:${d.range.start.line + 1}:${d.range.start.character + 1} ${sev[d.severity]}: ${d.message.split("\n")[0]}${d.source ? ` (${d.source})` : ""}` });
  }
  if (!rows.length) return p ? `No problems reported for ${p}. (Diagnostics exist only for files a language server has analysed; open the file if needed.)` : "No problems reported in the workspace.";
  rows.sort((x, y) => x.s - y.s);
  const shown = rows.slice(0, 150);
  return `${rows.length} problem(s):\n${shown.map((r) => r.line).join("\n")}${rows.length > shown.length ? `\n… and ${rows.length - shown.length} more` : ""}`;
}

/** Execute one tool call. Never throws: errors become `ok: false` results for the model. */
export async function runTool(host: ToolHost, name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  try {
    if (WRITE_TOOLS.includes(name as ToolName) && !host.trusted) throw new ToolError("This workspace is not trusted (Restricted Mode); editing files and running commands are disabled.");
    let output: string;
    switch (name as ToolName) {
      case "list_files":
        output = await listFiles(host, args);
        break;
      case "read_file":
        output = await readFile(host, args);
        break;
      case "search":
        output = await search(host, args);
        break;
      case "edit_file":
        output = await editFile(host, args);
        break;
      case "write_file":
        output = await writeFile(host, args);
        break;
      case "run_command": {
        const r = await runCommand(host, args);
        return { ok: r.ok, output: truncateResult(r.output) };
      }
      case "get_diagnostics":
        output = await diagnostics(host, args);
        break;
      case "spawn_agents":
        return await spawnAgents(host, args);
      default:
        throw new ToolError(`Unknown tool: ${name}`);
    }
    return { ok: true, output: truncateResult(output) };
  } catch (e) {
    const msg = e instanceof ToolError || e instanceof PathError ? e.message : `Tool failed: ${(e as Error).message}`;
    return { ok: false, output: `Error: ${msg}` };
  }
}

/** Run the agents the model asked for and hand their reports back as one text result. */
async function spawnAgents(host: ToolHost, args: Record<string, unknown>): Promise<ToolOutcome> {
  if (!host.spawnAgents) throw new ToolError("Sub-agents are not available here.");
  const raw = Array.isArray(args.agents) ? args.agents : [];
  const specs: AgentSpec[] = raw
    .map((a) => {
      const o = (a ?? {}) as Record<string, unknown>;
      return { title: String(o.title ?? "").trim().slice(0, 60), task: String(o.task ?? "").trim() };
    })
    .filter((a) => a.task);
  if (!specs.length) throw new ToolError("No agent has a task. Give each agent a `task`.");
  const results = await host.spawnAgents(specs, host.signal);
  const ok = results.every((r) => r.ok);
  const body = results
    .map((r) => {
      const head = `### ${r.title} — ${r.ok ? "done" : "failed"} (${r.rounds} rounds, ${r.steps} tool calls${r.files.length ? `, changed: ${r.files.join(", ")}` : ""})`;
      return `${head}\n${r.output.trim() || "(no report)"}`;
    })
    .join("\n\n");
  return { ok, output: `Reports from ${results.length} agent(s):\n\n${body}` };
}

/** Short human summary of a call's arguments for the chat step header. */
export function summarizeArgs(name: string, args: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  switch (name) {
    case "list_files":
      return [s(args.path) || ".", s(args.glob)].filter(Boolean).join(" ");
    case "read_file": {
      const range = args.start_line || args.end_line ? `:${args.start_line ?? 1}-${args.end_line ?? ""}` : "";
      return s(args.path) + range;
    }
    case "search":
      return `"${s(args.query).slice(0, 60)}"${args.glob ? ` in ${s(args.glob)}` : ""}`;
    case "edit_file":
    case "write_file":
      return s(args.path);
    case "run_command":
      return s(args.command).slice(0, 120);
    case "get_diagnostics":
      return s(args.path) || "workspace";
    case "spawn_agents": {
      const list = Array.isArray(args.agents) ? args.agents : [];
      const titles = list.map((a) => String((a as Record<string, unknown>)?.title ?? "").trim()).filter(Boolean);
      return titles.length ? `${titles.length}: ${titles.join("، ")}` : `${list.length} agent(s)`;
    }
    default:
      return "";
  }
}
