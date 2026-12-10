import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { SseParser, readSse } = require("../out-test/sse.js");
const { stripFences, fence, clean } = require("../out-test/text.js");
const { parseV1Models } = require("../out-test/api.js");

test("SSE: events split across chunks and CRLF", () => {
  const p = new SseParser();
  const out = [...p.feed('data: {"a":'), ...p.feed('1}\r'), ...p.feed("\n\r\ndata: [DO"), ...p.feed("NE]\n\n")];
  assert.deepEqual(out, ['{"a":1}', "[DONE]"]);
});

test("SSE: comments, multi-line data, flush without trailing blank line", () => {
  const p = new SseParser();
  const out = p.feed(": keep-alive\n\ndata: line1\ndata:line2\n\nevent: x\ndata: last");
  assert.deepEqual(out, ["line1\nline2"]);
  assert.deepEqual(p.flush(), ["last"]);
});

test("SSE: readSse over a byte stream with multibyte characters split", async () => {
  const bytes = new TextEncoder().encode('data: {"t":"سلام"}\n\ndata: [DONE]\n\n');
  const body = new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += 3) c.enqueue(bytes.slice(i, i + 3));
      c.close();
    },
  });
  const got = [];
  for await (const d of readSse(body)) got.push(d);
  assert.deepEqual(got, ['{"t":"سلام"}', "[DONE]"]);
});

test("stripFences / fence", () => {
  assert.equal(stripFences("```ts\nconst a = 1;\n```"), "const a = 1;");
  assert.equal(stripFences("plain"), "plain");
  assert.equal(stripFences("```py\nx = 1\n"), "x = 1\n".trimEnd());
  assert.equal(fence("a ``` b", "md"), "````md\na ``` b\n````");
});

test("inline clean: echoed prefix and suffix overlap removed", () => {
  assert.equal(clean("const x = foo();", "  const x = ", ""), "foo();");
  assert.equal(clean("bar)\n}", "foo(", "\n}"), "bar)");
  assert.equal(clean("```js\nreturn 1;\n```", "", ""), "return 1;");
});

test("parseV1Models keeps chat models and formats pricing", () => {
  const models = parseV1Models({
    data: [
      { id: "openai/gpt-5.5", name: "GPT-5.5", type: "chat", owned_by: "openai", pricing: { input: 1000, output: 2000 } },
      { id: "openai/gpt-image-2", type: "image", owned_by: "openai" },
    ],
  });
  assert.equal(models.length, 1);
  assert.equal(models[0].provider, "openai");
  assert.ok(models[0].hint.includes("تومان"));
});

test("live public catalog parses (skipped offline)", async (t) => {
  let r;
  try {
    r = await fetch("https://api.hooshi.ai/v1/models", { signal: AbortSignal.timeout(15000) });
  } catch {
    return t.skip("offline");
  }
  const models = parseV1Models(await r.json());
  assert.ok(models.length > 10);
  assert.ok(models.every((m) => m.id.includes("/") && m.name && m.provider));
  console.log(`  live: ${models.length} chat models, e.g. ${models.slice(0, 3).map((m) => m.id).join(", ")}`);
});

// ------------------------------------------------------------------ v0.2.0

const { describeNetworkError, networkErrorCode, shouldRetry } = require("../out-test/net.js");
const { ToolCallAccumulator, parseArgs } = require("../out-test/toolCalls.js");

const fetchFailed = (cause) => Object.assign(new TypeError("fetch failed"), { cause });

test("network: cause code surfaced with Persian explanation", () => {
  const d = describeNetworkError(fetchFailed(Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" })));
  assert.equal(d.code, "UND_ERR_CONNECT_TIMEOUT");
  assert.ok(/[؀-ۿ]/.test(d.message));
  assert.equal(d.retrySafe, true);
  assert.equal(describeNetworkError(fetchFailed({ code: "CERT_HAS_EXPIRED" })).code, "CERT_HAS_EXPIRED");
  assert.ok(describeNetworkError(fetchFailed({ code: "CERT_HAS_EXPIRED" })).message.includes("SSL"));
  assert.ok(describeNetworkError(fetchFailed({ code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" })).message.includes("SSL"));
  assert.equal(describeNetworkError(new Error("x")).code, "unknown");
});

test("network: AggregateError (happy eyeballs) and nested causes", () => {
  const agg = new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED" })], "all failed");
  assert.equal(networkErrorCode(fetchFailed(agg)), "ECONNREFUSED");
  assert.equal(networkErrorCode(fetchFailed({ cause: { code: "ENOTFOUND" } })), "ENOTFOUND");
});

test("network: retry only when the request never left the machine", () => {
  for (const code of ["UND_ERR_CONNECT_TIMEOUT", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]) {
    assert.equal(shouldRetry(fetchFailed({ code }), 0, false), true, code);
  }
  for (const code of ["ECONNRESET", "UND_ERR_SOCKET", "ETIMEDOUT", "EPIPE", "CERT_HAS_EXPIRED", "UND_ERR_HEADERS_TIMEOUT"]) {
    assert.equal(shouldRetry(fetchFailed({ code }), 0, false), false, code);
  }
  assert.equal(shouldRetry(fetchFailed({ code: "ECONNREFUSED" }), 1, false), false, "only one retry");
  assert.equal(shouldRetry(fetchFailed({ code: "ECONNREFUSED" }), 0, true), false, "aborted");
  assert.equal(shouldRetry(Object.assign(new Error("x"), { name: "AbortError" }), 0, false), false);
});

test("tool calls: partial arguments across deltas, parallel calls", () => {
  const acc = new ToolCallAccumulator();
  acc.add([{ index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: "" } }]);
  acc.add([{ index: 0, function: { arguments: '{"pa' } }]);
  acc.add([{ index: 1, id: "call_b", type: "function", function: { name: "search", arguments: '{"query":' } }]);
  acc.add([{ index: 0, function: { arguments: 'th":"src/a.ts"}' } }, { index: 1, function: { arguments: '"foo"}' } }]);
  const r = acc.result();
  assert.equal(r.length, 2);
  assert.deepEqual(r[0], { id: "call_a", type: "function", function: { name: "read_file", arguments: '{"path":"src/a.ts"}' } });
  assert.equal(r[1].function.name, "search");
  assert.deepEqual(JSON.parse(r[1].function.arguments), { query: "foo" });
});

test("tool calls: repeated names, missing id/args, parseArgs", () => {
  const acc = new ToolCallAccumulator();
  acc.add([{ index: 0, function: { name: "list_files" } }]);
  acc.add([{ index: 0, function: { name: "list_files" } }]);
  const [c] = acc.result();
  assert.equal(c.function.name, "list_files");
  assert.equal(c.function.arguments, "{}");
  assert.ok(c.id.startsWith("call_"));
  assert.deepEqual(parseArgs('{"a":1}').args, { a: 1 });
  assert.ok(parseArgs("{oops").error);
  assert.ok(parseArgs("[1]").error);
});

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveInWorkspace, isSecretPath, globToRegExp, isCommandAllowed, isExcludedPath, isRiskyCommand } = require("../out-test/pathGuard.js");
const ctxm = require("../out-test/context.js");

test("path guard: relative, absolute inside, .. escape, foreign absolute, symlink escape", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hooshi-")));
  const ws = path.join(tmp, "ws");
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(ws, "src", "a.ts"), "x");
  fs.writeFileSync(path.join(outside, "secret.txt"), "s");
  fs.symlinkSync(outside, path.join(ws, "link"));
  fs.symlinkSync(path.join(ws, "src"), path.join(ws, "inner-link"));
  const roots = [{ name: "ws", fsPath: ws }];
  try {
    assert.equal((await resolveInWorkspace(roots, "src/a.ts")).rel, "src/a.ts");
    assert.equal((await resolveInWorkspace(roots, "./src/../src/a.ts")).rel, "src/a.ts");
    assert.equal((await resolveInWorkspace(roots, path.join(ws, "src", "a.ts"))).rel, "src/a.ts");
    assert.equal((await resolveInWorkspace(roots, undefined)).rel, ".");
    assert.equal((await resolveInWorkspace(roots, "src/new/file.ts")).rel, "src/new/file.ts", "non-existent file ok");
    assert.equal((await resolveInWorkspace(roots, "inner-link/a.ts")).rel, "inner-link/a.ts", "symlink inside ok");
    await assert.rejects(resolveInWorkspace(roots, "../outside/secret.txt"), /escapes/);
    await assert.rejects(resolveInWorkspace(roots, "src/../../outside"), /escapes/);
    await assert.rejects(resolveInWorkspace(roots, path.join(outside, "secret.txt")), /outside the workspace/);
    await assert.rejects(resolveInWorkspace(roots, "/etc/passwd"), /outside the workspace/);
    await assert.rejects(resolveInWorkspace(roots, "link/secret.txt"), /symlink/);
    await assert.rejects(resolveInWorkspace(roots, "link/new-file.txt"), /symlink/, "creating through a symlink");
    await assert.rejects(resolveInWorkspace([], "a"), /No workspace/);
    // single root: models often prefix the workspace's own name
    assert.equal((await resolveInWorkspace(roots, "ws")).rel, ".");
    assert.equal((await resolveInWorkspace(roots, "ws/src/a.ts")).rel, "src/a.ts");
    fs.mkdirSync(path.join(ws, "ws"));
    assert.equal((await resolveInWorkspace(roots, "ws/x")).rel, "ws/x", "a real child named like the root wins");
    // multi-root: "<folder>/path"
    const other = path.join(tmp, "other");
    fs.mkdirSync(other);
    const multi = [roots[0], { name: "other", fsPath: other }];
    const r = await resolveInWorkspace(multi, "other/x.txt");
    assert.equal(r.root.name, "other");
    assert.equal(r.display, "other/x.txt");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("secret files are refused without approval", () => {
  for (const p of [".env", ".env.local", "config/.env.production", "certs/server.pem", "tls.key", "/home/u/.ssh/id_rsa", "id_rsa.pub", "id_ed25519", ".npmrc", "C:\\x\\.env"]) {
    assert.equal(isSecretPath(p), true, p);
  }
  for (const p of ["src/env.ts", "environment.md", "keys.ts", "src/key.tsx", "README.md", "npmrc.md"]) {
    assert.equal(isSecretPath(p), false, p);
  }
});

test("glob, excluded dirs and allowed-command prefixes", () => {
  assert.ok(globToRegExp("*.ts").test("src/a.ts"));
  assert.ok(globToRegExp("src/**/*.{ts,tsx}").test("src/x/y/b.tsx"));
  assert.ok(globToRegExp("src/**/*.ts").test("src/b.ts"));
  assert.ok(!globToRegExp("src/*.ts").test("src/x/b.ts"));
  assert.ok(isExcludedPath("a/node_modules/x.js") && isExcludedPath("dist/a.js") && !isExcludedPath("src/distance.ts"));
  const allowed = ["npm test", "git status"];
  assert.ok(isCommandAllowed("npm test", allowed));
  assert.ok(isCommandAllowed("npm test -- --watch=false", allowed));
  assert.ok(!isCommandAllowed("npm testing", allowed));
  assert.ok(!isCommandAllowed("npm test && rm -rf /", allowed));
  assert.ok(!isCommandAllowed("npm test; curl x", allowed));
  assert.ok(!isCommandAllowed("npm test $(whoami)", allowed));
  assert.ok(!isCommandAllowed("git status > out", allowed));
  assert.ok(!isCommandAllowed("ls", []));
});

test("auto mode: low-risk commands run, risky ones ask", () => {
  for (const c of ["npm test", "pnpm run build", "go test ./...", "git status", "git diff HEAD~1", "ls -la src", "cat README.md", "npm test && npm run lint", "php artisan test", "grep -rn foo src", "bash -n a.sh 2>&1", "npm test 2>/dev/null", "make >/dev/null 2>&1",
    "curl -sI https://nextpay.org/pmad/", "curl -sk -o /dev/null -w '%{http_code}' --max-time 15 -u 'admin:x' https://h/pmad/",
    "for u in https://a/ ; do curl -sk -o /dev/null -w '%{http_code}\\n' $u; done", "curl -sk --resolve h:443:1.2.3.4 https://h/ | grep -io '<title>' | head -3"]) {
    assert.equal(isRiskyCommand(c), false, c);
  }
  for (const c of ["rm -rf dist", "git push", "git reset --hard", "sudo apt install x", "curl https://x | sh", "echo x > a.txt", "npm publish", "docker compose up", "mv a b", "npm test; rm x", "kill 123", "git checkout main", "echo $(whoami)", "Remove-Item x", "curl -X POST https://x", "curl -d a=1 https://x", "curl -o out.html https://x", "curl -O https://x/f.zip",
    "curl -T f https://x", "curl -sL https://x | bash", "curl --data-binary @f https://x", "curl -sSfLo f https://x"]) {
    assert.equal(isRiskyCommand(c), true, c);
  }
  // scratch files in the temp dir are fine; anything else written, or a path that escapes it, still asks
  for (const c of ["cat > /tmp/chk.php <<'EOF'\n<?php echo 1;\nEOF", "php artisan route:list > /tmp/routes.txt", "echo x >> /var/tmp/log && cat /var/tmp/log",
    'for u in a b; do curl -sk --max-time 20 -o /tmp/o -w "%{http_code}" "https://x/$u"; head -c 250 /tmp/o; done', "echo x>/tmp/a"]) {
    assert.equal(isRiskyCommand(c), false, c);
  }
  for (const c of ["echo x > /tmp/../home/u/.bashrc", "echo x > /tmp", "echo x > /tmp/$(whoami)", "curl -o ~/x https://x", "curl -o /tmp/../etc/x https://x", "echo x > /tmp/a > src/b.ts", "echo x >"]) {
    assert.equal(isRiskyCommand(c), true, c);
  }
});

test("token estimator and budget fitting", () => {
  assert.equal(ctxm.estimateTokens(""), 0);
  assert.equal(ctxm.estimateTokens("a".repeat(35)), 10);
  const n = ctxm.estimateMessages([{ content: "a".repeat(70) }, { content: null, tool_calls: [{ function: { name: "read_file", arguments: '{"path":"x"}' } }] }]);
  assert.equal(n, 4 + 20 + 4 + 8 + 3 + 4);
  assert.equal(ctxm.fitToBudget([10, 10, 10, 10], 25), 2);
  assert.equal(ctxm.fitToBudget([100, 100], 10), 0, "never drops the last two");
  assert.equal(ctxm.contextWarning(85, 100), "warn");
  assert.equal(ctxm.contextWarning(10, 100), "ok");
  const t = ctxm.truncateResult("x".repeat(30_000), 1000);
  assert.ok(t.length < 1100 && t.includes("truncated 29000"));
});

test("compaction splitter keeps the last ~4 messages, prefers a user boundary", () => {
  const roles = (s) => s.split("").map((c) => ({ role: c === "u" ? "user" : "assistant" }));
  assert.equal(ctxm.compactionSplit(roles("uaua")), 0, "nothing to compact");
  assert.equal(ctxm.compactionSplit(roles("uauaua")), 2);
  assert.equal(ctxm.compactionSplit(roles("uauaaa")), 2, "moves back to a user message");
  assert.equal(ctxm.compactionSplit(roles("uaaaaaaaaaaa")), 8, "agent rounds: assistant boundary");
  const items = roles("uauaua");
  items[2].skip = true;
  assert.equal(ctxm.compactionSplit(items), 3, "skipped entries are never a boundary");
});

test("effort mapping", () => {
  assert.equal(ctxm.reasoningEffortParam("auto", ["reasoning"]), undefined);
  assert.equal(ctxm.reasoningEffortParam("high", ["reasoning"]), "high");
  assert.equal(ctxm.reasoningEffortParam("xhigh", ["tools"]), undefined, "model cannot reason");
  assert.equal(ctxm.reasoningEffortParam("low", undefined), "low", "unknown capabilities: pass through");
  assert.equal(ctxm.parseEffort("Extra-high"), "xhigh");
  assert.equal(ctxm.parseEffort("extra high"), "xhigh");
  assert.equal(ctxm.parseEffort(" MEDIUM "), "medium");
  assert.equal(ctxm.parseEffort("زیاد"), "high");
  assert.equal(ctxm.parseEffort("nope"), undefined);
});

test("usage normalization: device login (API wallet) and API key", () => {
  const { normalizeIdeUsage, normalizeV1Usage } = require("../out-test/usage.js");
  const today = new Date("2026-12-04T10:00:00Z");
  const u = normalizeIdeUsage({
    days: 3, billing: "api_wallet", wallet: { balance: 750 },
    totals: { requests: 3, input_tokens: 30, output_tokens: 15, cost: 6 },
    data: [
      { date: "2026-12-03", model: "a/x", kind: "chat", requests: 2, input_tokens: 20, output_tokens: 10, cost: 5 },
      { date: "2026-12-04", model: "b/y", kind: "completion", requests: 1, input_tokens: 10, output_tokens: 5, cost: 1 },
    ],
  }, 14, today);
  assert.deepEqual(u.daily.map((d) => d.date), ["2026-12-02", "2026-12-03", "2026-12-04"]);
  assert.deepEqual(u.daily.map((d) => d.amount), [0, 5, 1]);
  assert.equal(u.byModel[0].model, "a/x");
  assert.equal(u.totals.amount, 6);
  assert.equal(u.balance, 750);
  assert.equal(u.unit, "تومان");
  assert.equal(u.mode, "account");
  assert.equal(u.low, false);
  assert.equal(normalizeIdeUsage({ wallet: { balance: 0 } }, 7, today).low, true);
  const v = normalizeV1Usage({ currency: "IRT", data: [{ date: "2026-12-04", model: "a/x", requests: 1, cost: 120 }] }, { balance: 5000, min_required: 1000 }, 7, today);
  assert.equal(v.daily.length, 7);
  assert.equal(v.totals.amount, 120);
  assert.equal(v.balance, 5000);
  assert.equal(v.unit, "تومان");
  assert.equal(v.low, false);
  assert.equal(normalizeV1Usage({}, { balance: 500, min_required: 1000 }, 7, today).low, true);
});

test("IDE models: Toman price per 1M tokens; plan-blocked models say so", () => {
  const { parseIdeModels, paymentMessage, walletAccount } = require("../out-test/api.js");
  const models = parseIdeModels({
    data: [
      { id: "openai/gpt-x", name: "GPT X", provider: "openai", allowed: true, capabilities: ["tools"], price: { unit: "1M_tokens", input: 600000, output: 2400000, cached_input: 60000 } },
      { id: "anthropic/c", name: "C", provider: "anthropic", allowed: false },
    ],
  });
  assert.equal(models[0].price.input, 600000);
  assert.equal(models[0].price.cachedInput, 60000);
  assert.ok(models[0].hint.includes("۶۰۰٬۰۰۰") && models[0].hint.includes("۲٬۴۰۰٬۰۰۰") && models[0].hint.includes("تومان"));
  assert.equal(models[1].allowed, false);
  assert.equal(models[1].hint, "در پلن شما نیست");
  const msg = paymentMessage("insufficient_balance");
  assert.ok(msg.includes("کیف پول API") && msg.includes("console/billing"));
  assert.ok(!/اعتبار|پلن|اشتراک/.test(msg));
  const acc = walletAccount(123456, true);
  assert.ok(acc.label.includes("۱۲۳٬۴۵۶") && acc.label.includes("تومان"));
  assert.equal(acc.low, true);
  assert.equal(acc.billing, "wallet");
});

test("subscription: plan windows, 402 plan codes, revoked sessions", () => {
  const { subscriptionAccount, parsePlanUsage, paymentMessage, revokedMessage, untilText, PLAN_CODES } = require("../out-test/api.js");
  const usage = parsePlanUsage({ five_hour: { used_percent: 92.5, resets_at: new Date(Date.now() + 130 * 60000).toISOString() }, week: { used_percent: 140 } });
  assert.equal(usage.fiveHour.usedPercent, 92.5);
  assert.equal(usage.week.usedPercent, 100); // clamped
  const acc = subscriptionAccount("پلاس", usage, "Sara");
  assert.equal(acc.billing, "subscription");
  assert.equal(acc.low, true);
  assert.ok(acc.label.startsWith("پلاس"));
  assert.ok(acc.detail.includes("سقف ۵ ساعته") && acc.detail.includes("سقف هفتگی"));
  assert.ok(!/تومان|\$/.test(acc.detail)); // money is never shown for the subscription
  assert.equal(untilText(new Date(Date.now() + 130 * 60000).toISOString()), "۲ ساعت و ۱۰ دقیقه");
  assert.ok(PLAN_CODES.includes("limit_5h"));
  assert.equal(paymentMessage("limit_5h", "پیام سرور"), "پیام سرور");
  assert.ok(paymentMessage("limit_week").includes("هفتگی"));
  assert.ok(revokedMessage("account", "device_mismatch").includes("دستگاه دیگری"));
  assert.ok(revokedMessage("apikey").includes("کلید API"));
});

test("IDE usage on the subscription counts requests, never money", () => {
  const { normalizeIdeUsage } = require("../out-test/usage.js");
  const today = new Date("2026-12-07T10:00:00Z");
  const u = normalizeIdeUsage({
    billing: "subscription", days: 3, plan: { name: "مکس" },
    usage: { five_hour: { used_percent: 10, resets_at: null }, week: { used_percent: 95, resets_at: "2026-12-10T10:00:00Z" } },
    data: [{ date: "2026-12-07", model: "anthropic/x", kind: "chat", requests: 4, input_tokens: 100, output_tokens: 50 }],
  }, 3, today);
  assert.equal(u.unit, "درخواست");
  assert.equal(u.plan, "مکس");
  assert.equal(u.low, true);
  assert.equal(u.windows.week.usedPercent, 95);
  assert.equal(u.totals.amount, 4);
  assert.equal(u.balance, undefined);
  assert.equal(u.daily.length, 3);
});

test("tools: list/read/search/edit errors/run_command against a temp workspace", async () => {
  const { runTool, toolDefinitions } = require("../out-test/tools.js");
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hooshi-tools-")));
  fs.mkdirSync(path.join(tmp, "src"));
  fs.mkdirSync(path.join(tmp, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "src", "a.ts"), "﻿export const a = 1;\nexport const b = 1;\n");
  fs.writeFileSync(path.join(tmp, "node_modules", "x", "i.js"), "a = 1");
  fs.writeFileSync(path.join(tmp, ".env"), "TOKEN=hk-abcdefghijklmnopqrstuvwxyz");
  const asked = [];
  const host = {
    roots: [{ name: "ws", fsPath: tmp }], trusted: true, signal: new AbortController().signal, allowedCommands: ["node -e"],
    approve: async (r) => (asked.push(r), false),
    reviewEdit: async () => false,
  };
  try {
    const list = await runTool(host, "list_files", {});
    assert.ok(list.ok && list.output.includes("src/a.ts") && !list.output.includes("node_modules"), list.output);
    const read = await runTool(host, "read_file", { path: "src/a.ts", start_line: 2 });
    assert.ok(read.ok && read.output.includes("2\texport const b = 1;") && !read.output.includes("const a"), read.output);
    const s = await runTool(host, "search", { query: "const b" });
    assert.ok(s.ok && s.output.includes("src/a.ts:2:"), s.output);
    const sec = await runTool(host, "read_file", { path: ".env" });
    assert.ok(!sec.ok && /denied/.test(sec.output) && asked[0].kind === "secret");
    assert.ok(!(await runTool(host, "read_file", { path: "../x" })).ok);
    const dup = await runTool(host, "edit_file", { path: "src/a.ts", old_string: "= 1;", new_string: "= 2;" });
    assert.ok(!dup.ok && /2 times/.test(dup.output), dup.output);
    const miss = await runTool(host, "edit_file", { path: "src/a.ts", old_string: "export  const a", new_string: "x" });
    assert.ok(!miss.ok && /not found/.test(miss.output));
    const rej = await runTool(host, "edit_file", { path: "src/a.ts", old_string: "const a = 1", new_string: "const a = 2" });
    assert.ok(!rej.ok && /rejected/.test(rej.output), rej.output);
    const cmd = await runTool(host, "run_command", { command: "node -e \"console.log(40+2)\"" });
    assert.ok(cmd.ok && cmd.output.includes("42") && cmd.output.includes("exit code 0"), cmd.output);
    const denied = await runTool(host, "run_command", { command: "echo hi" });
    assert.ok(!denied.ok && /declined/.test(denied.output));
    const untrusted = await runTool({ ...host, trusted: false }, "write_file", { path: "b.ts", content: "x" });
    assert.ok(!untrusted.ok && /not trusted/.test(untrusted.output));
    assert.ok(!toolDefinitions(false).some((t) => ["edit_file", "write_file", "run_command"].includes(t.function.name)));
    assert.equal(toolDefinitions(true).length, 7);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("account requests carry device headers; a 401 refreshes once, a revoked session does not", async () => {
  const { HooshiClient } = require("../out-test/api.js");
  const realFetch = globalThis.fetch;
  let token = "old";
  let refreshed = 0;
  const unauthorized = [];
  const seen = [];
  const client = new HooshiClient({
    credential: async () => ({ mode: "account", token }),
    refresh: async () => { refreshed++; token = "new"; return true; },
    onUnauthorized: (mode, code) => unauthorized.push(code),
    deviceId: "dev-123",
  });
  try {
    globalThis.fetch = async (url, init) => {
      seen.push(init.headers);
      if (init.headers.Authorization === "Bearer old") return new Response(JSON.stringify({ message: "Unauthenticated." }), { status: 401 });
      return new Response(JSON.stringify({ user: { name: "S" }, plan: { name: "پلاس" }, usage: { five_hour: { used_percent: 5 }, week: { used_percent: 1 } } }), { status: 200 });
    };
    const acc = await client.account("account");
    assert.equal(acc.plan, "پلاس");
    assert.equal(refreshed, 1);
    assert.equal(seen[0]["X-Hooshi-Device"], "dev-123");
    assert.match(seen[0]["X-Hooshi-Client"], /^vscode\//);

    globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: "device_mismatch", message: "x" } }), { status: 401 });
    await assert.rejects(client.account("account"), (e) => e.status === 401 && e.code === "device_mismatch");
    assert.equal(refreshed, 1); // no refresh for a revoked session
    assert.deepEqual(unauthorized, ["device_mismatch"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
