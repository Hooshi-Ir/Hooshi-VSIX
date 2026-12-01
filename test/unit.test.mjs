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
