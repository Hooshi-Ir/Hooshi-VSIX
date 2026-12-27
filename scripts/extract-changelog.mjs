#!/usr/bin/env node
/**
 * Validates that the release git tag matches `package.json` version and extracts
 * the matching release notes section from `CHANGELOG.md`.
 *
 * Usage:
 *   node scripts/extract-changelog.mjs [--tag v1.0.4] [--out RELEASE_NOTES.md] [--github-output $GITHUB_OUTPUT]
 */

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i];
    if (key === "--tag" && argv[i + 1]) args.tag = argv[++i];
    else if (key === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (key === "--github-output" && argv[i + 1]) args.githubOutput = argv[++i];
  }
  return args;
}

export function extractChangelogSection(changelogText, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const targetHeaderRe = new RegExp(
    `^##\\s+\\[?v?${escaped}\\]?(?:\\s+[-—(].*)?\\s*$`,
    "i",
  );
  const anyVersionHeaderRe = /^##\s+/;

  const lines = changelogText.split(/\r?\n/);
  let startIdx = -1;
  let endIdx = lines.length;

  for (let i = 0; i < lines.length; i++) {
    if (startIdx === -1) {
      if (targetHeaderRe.test(lines[i].trim())) {
        startIdx = i + 1;
      }
    } else if (anyVersionHeaderRe.test(lines[i].trim())) {
      endIdx = i;
      break;
    }
  }

  if (startIdx === -1) return "";
  return lines.slice(startIdx, endIdx).join("\n").trim();
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

if (isMain) {
  const args = parseArgs(process.argv);
  const rootDir = resolve(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
  const pkg = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));
  const pkgVersion = String(pkg.version ?? "").trim();

  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkgVersion)) {
    console.error(`❌ Invalid version "${pkgVersion}" in package.json.`);
    process.exit(1);
  }

  const rawTag = args.tag ? String(args.tag).trim() : `v${pkgVersion}`;
  const tagVersion = rawTag.replace(/^[vV]/, "");

  if (tagVersion !== pkgVersion) {
    console.error(
      `❌ Version mismatch: release tag "${rawTag}" (${tagVersion}) does not match package.json version "${pkgVersion}".\n` +
        `لطفاً ابتدا فیلد "version" در package.json را با تگ "${rawTag}" یکسان کنید.`,
    );
    process.exit(1);
  }

  let notes = "";
  try {
    const changelog = readFileSync(resolve(rootDir, "CHANGELOG.md"), "utf8");
    notes = extractChangelogSection(changelog, pkgVersion);
  } catch {
    notes = "";
  }

  if (!notes) {
    notes = `انتشار نسخهٔ ${pkgVersion} افزونهٔ هوشی (Hooshi AI).`;
    console.warn(`⚠️ No "## ${pkgVersion}" section found in CHANGELOG.md; using fallback release note.`);
  }

  const vsixName = `${pkg.name}-${pkgVersion}.vsix`;

  if (args.out) {
    writeFileSync(resolve(process.cwd(), args.out), `${notes}\n`, "utf8");
  }

  if (args.githubOutput) {
    const lines = [
      `version=${pkgVersion}`,
      `tag=${rawTag}`,
      `vsix=${vsixName}`,
    ];
    appendFileSync(args.githubOutput, `${lines.join("\n")}\n`, "utf8");
  }

  console.log(`✅ Verified version ${pkgVersion} (tag: ${rawTag}, artifact: ${vsixName})`);
}
