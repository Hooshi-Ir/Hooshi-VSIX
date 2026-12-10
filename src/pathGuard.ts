// Workspace path confinement and sensitive-file rules for agent tools. Node-only (no vscode), unit-tested.
import * as fs from "fs";
import * as path from "path";

export interface WorkspaceRoot {
  name: string;
  /** absolute file-system path of the folder */
  fsPath: string;
}

export class PathError extends Error {}

function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/** realpath of `p`, or of its nearest existing ancestor joined with the missing tail (for files about to be created). */
async function realpathLoose(p: string): Promise<string> {
  let cur = p;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await fs.promises.realpath(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

export interface Resolved {
  /** absolute path (as given, not symlink-resolved) */
  abs: string;
  root: WorkspaceRoot;
  /** path relative to its root, "/" separated */
  rel: string;
  /** label shown to the model/user: "rel" or "folder/rel" in multi-root workspaces */
  display: string;
}

/**
 * Resolve a model-supplied path inside one of the workspace folders.
 * Accepts relative paths (against the first folder, or "<folderName>/…" in multi-root workspaces)
 * and absolute paths that already lie inside a folder. Rejects `..` escapes, foreign absolute paths
 * and symlinks that point outside the workspace.
 */
export async function resolveInWorkspace(roots: WorkspaceRoot[], input: string | undefined): Promise<Resolved> {
  if (!roots.length) throw new PathError("No workspace folder is open. Ask the user to open a folder first.");
  const raw = (input ?? "").trim().replace(/^["']|["']$/g, "") || ".";
  if (raw.includes("\0")) throw new PathError("Invalid path.");
  let root: WorkspaceRoot | undefined;
  let abs: string;
  if (path.isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw)) {
    abs = path.resolve(raw);
    root = roots.find((r) => inside(path.resolve(r.fsPath), abs));
    if (!root) throw new PathError(`Path is outside the workspace: ${raw}. Use a path relative to the workspace root.`);
  } else {
    const norm = raw.replace(/\\/g, "/");
    const first = norm.split("/")[0];
    // multi-root: "<folder>/…" picks the folder. Single root: models often prefix the workspace's own
    // name ("x-ui/src/…"); accept that unless a real child with that name exists.
    const named =
      roots.length > 1
        ? roots.find((r) => r.name === first)
        : first === roots[0].name && first !== "." && !fs.existsSync(path.join(roots[0].fsPath, first))
          ? roots[0]
          : undefined;
    root = named ?? roots[0];
    const rest = named ? norm.slice(first.length + 1) || "." : norm;
    abs = path.resolve(root.fsPath, rest);
    if (!inside(path.resolve(root.fsPath), abs)) throw new PathError(`Path escapes the workspace: ${raw}`);
  }
  // symlink escape check
  const realRoot = await realpathLoose(path.resolve(root.fsPath));
  const real = await realpathLoose(abs);
  if (!inside(realRoot, real)) throw new PathError(`Path resolves (via a symlink) outside the workspace: ${raw}`);
  const rel = path.relative(path.resolve(root.fsPath), abs).split(path.sep).join("/") || ".";
  return { abs, root, rel, display: roots.length > 1 ? `${root.name}/${rel}` : rel };
}

const SECRET_PATTERNS = [/^\.env/i, /\.pem$/i, /\.key$/i, /^id_rsa/i, /^id_(dsa|ecdsa|ed25519)/i, /^\.npmrc$/i];

/** Files whose content is likely secret: the agent needs explicit per-call approval to touch them. */
export function isSecretPath(p: string): boolean {
  const base = p.replace(/\\/g, "/").split("/").pop() ?? "";
  return SECRET_PATTERNS.some((r) => r.test(base));
}

/** Directories never listed/searched by the agent (in addition to .gitignore). */
export const ALWAYS_EXCLUDED_DIRS = ["node_modules", ".git", "dist", "build"];

export function isExcludedPath(rel: string): boolean {
  return rel.split("/").some((seg) => ALWAYS_EXCLUDED_DIRS.includes(seg));
}

/** Minimal glob → RegExp: `**`, `*`, `?`, `{a,b}`, `[abc]`. Patterns without "/" match the basename anywhere. */
export function globToRegExp(glob: string): RegExp {
  let g = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!g.includes("/")) g = `**/${g}`;
  let re = "";
  let inBrace = 0;
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*") {
      if (g[i + 1] === "*") {
        const slash = g[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else if (ch === "{") {
      inBrace++;
      re += "(?:";
    } else if (ch === "}" && inBrace) {
      inBrace--;
      re += ")";
    } else if (ch === "," && inBrace) re += "|";
    else if (ch === "[") {
      const end = g.indexOf("]", i);
      if (end === -1) re += "\\[";
      else {
        re += `[${g.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else re += ch.replace(/[.+^$()|\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Is a run_command call pre-approved by `hooshi.agent.allowedCommands`? Chained/redirected commands never are. */
export function isCommandAllowed(command: string, allowed: string[]): boolean {
  const cmd = command.trim();
  if (!cmd || /[;&|`<>\n\r]|\$\(/.test(cmd)) return false;
  return allowed.some((p) => {
    const prefix = p.trim();
    return !!prefix && (cmd === prefix || cmd.startsWith(prefix + " "));
  });
}

/**
 * Commands "auto" mode must still ask about: deleting/moving files, privilege changes, network/remote access,
 * history-rewriting or publishing git/npm/docker operations, shell redirection/piping into a shell.
 */
const RISKY_COMMAND =
  /(^|[\s;&|(])(rm|rmdir|del|erase|rd|mv|move|dd|mkfs\S*|format|chmod|chown|chgrp|sudo|su|doas|shutdown|reboot|halt|poweroff|kill|pkill|killall|taskkill|curl|wget|ssh|scp|rsync|ftp|nc|ncat|telnet|eval|exec|crontab|systemctl|service|iptables|ufw)(?=$|[\s;&|)])|\bgit\s+(push|reset|clean|rebase|checkout|restore|switch|merge|commit|tag|branch\s+-[dD]|stash\s+(drop|clear)|filter-branch|gc|remote)|\b(npm|pnpm|yarn|bun)\s+(publish|unpublish|login|logout|adduser|token|owner|deprecate)|\b(docker|podman|kubectl|helm|terraform)\b|\b(pip|pip3)\s+uninstall|\|\s*(sh|bash|zsh|pwsh|powershell|cmd)\b|\$\(|`|\b(Remove-Item|Move-Item|Set-ExecutionPolicy|Invoke-WebRequest|Invoke-Expression|iex|iwr)\b/i;

export function isRiskyCommand(command: string): boolean {
  // stream merges and discards (2>&1, >/dev/null, 2>/dev/null, >&2) write no file: not a reason to stop
  let cmd = command.trim().replace(/\d?>&\d|&?\d?>\s*\/dev\/null\b/g, " ");
  // a read-only HTTP check (curl GET/HEAD that sends no data and writes no file) is safe to run unasked
  cmd = cmd
    .split(/(\|\||&&|;|\|)/)
    .map((part) => (/^\s*(?:(?:do|then|else|time)\s+)?curl\s/.test(part) && isReadOnlyCurl(part) ? part.replace(/\bcurl\b/, "http-get") : part))
    .join("");
  // a file redirect (> / >>) outside quotes; inside quotes ('<title>', -w '%{x}>') it is just text.
  // Scratch files in the temp dir (cat > /tmp/check.php <<'EOF') touch nothing of the user's: not a reason to stop.
  const unquoted = cmd.replace(/'[^']*'|"[^"]*"/g, "''");
  const redirect = [...unquoted.matchAll(/>>?\s*(\S*)/g)].some((m) => !isScratchPath(m[1]));
  return redirect || RISKY_COMMAND.test(cmd);
}

/** /tmp/…, /var/tmp/…, $TMPDIR/…: a scratch file a command may write without asking (never with .. or expansions). */
export function isScratchPath(p: string): boolean {
  return /^(\/tmp|\/var\/tmp|\$\{?TMPDIR\}?)\/[\w.@%+=:,-]+(\/[\w.@%+=:,-]+)*$/.test(p) && !p.split("/").includes("..");
}

const CURL_WRITES = /(^|\s)(-[a-zA-Z]*[dFTOKJ][a-zA-Z]*\b|--(data\S*|form\S*|json|upload-file|remote-name\S*|config|output-dir|cookie-jar|create-dirs)\b|-c\s)/;

function isReadOnlyCurl(part: string): boolean {
  if (CURL_WRITES.test(part)) return false;
  // -o / --output only to /dev/null or a scratch file in the temp dir
  const out = part.match(/(?:^|\s)(?:-[a-zA-Z]*o|--output)(?:\s+|=)(\S+)/);
  if (out && out[1] !== "/dev/null" && !isScratchPath(out[1])) return false;
  const method = part.match(/(?:^|\s)(?:-X|--request)(?:\s+|=)['"]?(\w+)/);
  return !method || /^(GET|HEAD|OPTIONS)$/i.test(method[1]);
}
