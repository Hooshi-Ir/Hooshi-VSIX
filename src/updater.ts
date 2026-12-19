/**
 * Automatic update detection for the Hooshi VS Code extension.
 *
 * Checks three official sources concurrently so users inside Iran (without VPN) and outside Iran
 * always discover new releases automatically:
 *   1. Hooshi API (`{apiBaseUrl}/api/ide/version`) — reachable without VPN
 *   2. Open VSX Registry (`https://open-vsx.org/api/hooshi/hooshi-ai`)
 *   3. GitHub Releases (`https://api.github.com/repos/Hooshi-Ir/Hooshi-VSIX/releases/latest`)
 */

export interface ReleaseCandidate {
  version: string;
  releaseUrl: string;
  downloadUrl?: string;
  notes?: string;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

export const DEFAULT_RELEASE_URL = "https://github.com/Hooshi-Ir/Hooshi-VSIX/releases/latest";
export const OPENVSX_API_URL = "https://open-vsx.org/api/hooshi/hooshi-ai";
export const GITHUB_RELEASE_API_URL = "https://api.github.com/repos/Hooshi-Ir/Hooshi-VSIX/releases/latest";

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function cleanVersion(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/^[vV]/, "");
  return SEMVER_RE.test(trimmed) ? trimmed.split("+")[0] : undefined;
}

export function parseSemver(raw?: string | null): ParsedSemver | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const m = raw.trim().match(SEMVER_RE);
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4],
  };
}

/**
 * Standard SemVer comparison:
 *  1  if a > b
 * -1  if a < b
 *  0  if equal or either is invalid.
 * Stable releases outrank pre-releases of the same major.minor.patch (1.0.0 > 1.0.0-beta.1).
 */
export function compareSemver(a?: string | null, b?: string | null): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  return pa.prerelease!.localeCompare(pb.prerelease!);
}

/** Only stable releases (no pre-release tag) should trigger automatic update prompts for stable users. */
export function isStableSemver(v?: string | null): boolean {
  const p = parseSemver(v);
  return !!p && !p.prerelease;
}

/**
 * Security guard: automatic `.vsix` downloads are strictly restricted to Hooshi's official domains,
 * Open VSX, and the official Hooshi-Ir/Hooshi-VSIX GitHub repository / release asset storage.
 */
export function isTrustedDownloadUrl(url?: string | null, apiBaseUrl = "https://api.hooshi.ai", siteUrl = "https://hooshi.ai"): boolean {
  if (!url || typeof url !== "string") return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname;

  if (host === "open-vsx.org" || host.endsWith(".open-vsx.org")) {
    return path.toLowerCase().includes("/hooshi/") && path.toLowerCase().endsWith(".vsix");
  }
  if (host === "github.com") {
    return /^\/hooshi-ir\/hooshi-vsix\/releases\/download\/.+\.vsix$/i.test(path);
  }
  if (host === "objects.githubusercontent.com" || host === "release-assets.githubusercontent.com") {
    return true;
  }
  for (const base of [apiBaseUrl, siteUrl]) {
    try {
      const b = new URL(base);
      if (b.protocol === "https:" && b.hostname.toLowerCase() === host && path.toLowerCase().endsWith(".vsix")) return true;
    } catch {
      /* ignore invalid custom base */
    }
  }
  return false;
}

/** Trim noisy markdown headers/links from release notes into a concise 1–3 bullet summary for the update dialog. */
export function summarizeReleaseNotes(raw?: string | null, maxLines = 3): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("<!--") && !/^full changelog/i.test(l))
    .map((l) =>
      l
        .replace(/^[-*•]\s+/, "")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .trim(),
    )
    .filter((l) => l.length > 3);
  if (!lines.length) return undefined;
  return lines
    .slice(0, maxLines)
    .map((l) => (l.length > 120 ? `${l.slice(0, 117)}…` : l))
    .join("\n");
}

export function parseHooshiVersionPayload(data: unknown, apiBaseUrl?: string, siteUrl?: string): ReleaseCandidate | undefined {
  if (!data || typeof data !== "object") return undefined;
  const d = data as Record<string, unknown>;
  const version = cleanVersion(String(d.version ?? d.latest_version ?? ""));
  if (!version || !isStableSemver(version)) return undefined;
  const rawDl = typeof d.download_url === "string" ? d.download_url : typeof d.downloadUrl === "string" ? d.downloadUrl : undefined;
  const rawRel = typeof d.release_url === "string" ? d.release_url : typeof d.releaseUrl === "string" ? d.releaseUrl : undefined;
  return {
    version,
    releaseUrl: rawRel && /^https:\/\//i.test(rawRel) ? rawRel : DEFAULT_RELEASE_URL,
    downloadUrl: isTrustedDownloadUrl(rawDl, apiBaseUrl, siteUrl) ? rawDl : undefined,
    notes: summarizeReleaseNotes(typeof d.notes === "string" ? d.notes : undefined),
  };
}

export function parseOpenVsxPayload(data: unknown): ReleaseCandidate | undefined {
  if (!data || typeof data !== "object") return undefined;
  const d = data as Record<string, unknown>;
  if (d.error) return undefined;
  const version = cleanVersion(typeof d.version === "string" ? d.version : undefined);
  if (!version || !isStableSemver(version)) return undefined;
  const files = (d.files && typeof d.files === "object" ? d.files : {}) as Record<string, unknown>;
  const dl = typeof files.download === "string" ? files.download : undefined;
  return {
    version,
    releaseUrl: "https://open-vsx.org/extension/hooshi/hooshi-ai",
    downloadUrl: isTrustedDownloadUrl(dl) ? dl : undefined,
  };
}

export function parseGitHubReleasePayload(data: unknown): ReleaseCandidate | undefined {
  if (!data || typeof data !== "object") return undefined;
  const d = data as Record<string, unknown>;
  if (d.draft === true || d.prerelease === true) return undefined;
  const version = cleanVersion(typeof d.tag_name === "string" ? d.tag_name : typeof d.name === "string" ? d.name : undefined);
  if (!version || !isStableSemver(version)) return undefined;
  const assets = Array.isArray(d.assets) ? (d.assets as Record<string, unknown>[]) : [];
  const vsixAsset = assets.find((a) => typeof a?.name === "string" && a.name.toLowerCase().endsWith(".vsix") && typeof a?.browser_download_url === "string");
  const dl = vsixAsset ? String(vsixAsset.browser_download_url) : undefined;
  const htmlUrl = typeof d.html_url === "string" && /^https:\/\/github\.com\//i.test(d.html_url) ? d.html_url : DEFAULT_RELEASE_URL;
  return {
    version,
    releaseUrl: htmlUrl,
    downloadUrl: isTrustedDownloadUrl(dl) ? dl : undefined,
    notes: summarizeReleaseNotes(typeof d.body === "string" ? d.body : undefined),
  };
}

/**
 * Given candidates from multiple sources (Hooshi API, Open VSX, GitHub), picks the newest version
 * above `currentVersion` and merges missing metadata (e.g. notes from GitHub + direct downloadUrl from Open VSX)
 * across candidates that report that same winning version.
 */
export function resolveNewestRelease(currentVersion: string, candidates: (ReleaseCandidate | undefined)[]): ReleaseCandidate | undefined {
  const valid = candidates.filter((c): c is ReleaseCandidate => !!c && isStableSemver(c.version) && compareSemver(c.version, currentVersion) > 0);
  if (!valid.length) return undefined;

  let bestVersion = valid[0].version;
  for (const c of valid) {
    if (compareSemver(c.version, bestVersion) > 0) bestVersion = c.version;
  }
  const same = valid.filter((c) => compareSemver(c.version, bestVersion) === 0);
  const downloadUrl = same.find((c) => c.downloadUrl)?.downloadUrl;
  const notes = same.find((c) => c.notes)?.notes;
  const releaseUrl = same.find((c) => c.releaseUrl && c.releaseUrl !== DEFAULT_RELEASE_URL)?.releaseUrl ?? same[0].releaseUrl;
  return { version: bestVersion, releaseUrl, downloadUrl, notes };
}

export async function checkLatestRelease(opts: {
  currentVersion: string;
  apiBaseUrl: string;
  siteUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ReleaseCandidate | undefined> {
  const f = opts.fetchImpl ?? fetch;
  const timeout = opts.timeoutMs ?? 7000;
  const getJson = async (url: string): Promise<unknown> => {
    const res = await f(url, {
      headers: { Accept: "application/json", "User-Agent": `hooshi-vscode/${opts.currentVersion}` },
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) return undefined;
    return res.json();
  };

  const base = opts.apiBaseUrl.replace(/\/+$/, "");
  const [hooshiRes, ovsxRes, ghRes] = await Promise.allSettled([
    getJson(`${base}/api/ide/version`),
    getJson(OPENVSX_API_URL),
    getJson(GITHUB_RELEASE_API_URL),
  ]);

  const candidates: (ReleaseCandidate | undefined)[] = [
    hooshiRes.status === "fulfilled" ? parseHooshiVersionPayload(hooshiRes.value, opts.apiBaseUrl, opts.siteUrl) : undefined,
    ovsxRes.status === "fulfilled" ? parseOpenVsxPayload(ovsxRes.value) : undefined,
    ghRes.status === "fulfilled" ? parseGitHubReleasePayload(ghRes.value) : undefined,
  ];

  return resolveNewestRelease(opts.currentVersion, candidates);
}
