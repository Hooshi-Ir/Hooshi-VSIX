import * as esbuild from "esbuild";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");
const test = process.argv.includes("--test");

const common = { bundle: true, minify: production, sourcemap: !production, logLevel: "info", define: { __HOOSHI_VERSION__: JSON.stringify(pkg.version) } };

const builds = test
  ? [
      {
        ...common,
        entryPoints: { chatView: "src/chatView.ts", sse: "src/sse.ts", text: "src/text.ts", images: "src/images.ts", api: "src/api.ts", net: "src/net.ts", toolCalls: "src/toolCalls.ts", pathGuard: "src/pathGuard.ts", context: "src/context.ts", usage: "src/usage.ts", tools: "src/tools.ts", updater: "src/updater.ts", visionBridge: "src/visionBridge.ts", documents: "src/documents.ts", pdf: "src/pdf.ts" },
        outdir: "out-test",
        platform: "node",
        format: "cjs",
        target: "node18",
        alias: { vscode: "./test/vscode-stub.js" },
      },
    ]
  : [
      // extension host (Node)
      { ...common, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", platform: "node", format: "cjs", target: "node18", external: ["vscode"] },
      // chat webview (browser)
      { ...common, entryPoints: ["webview/main.ts"], outfile: "dist/webview.js", platform: "browser", format: "iife", target: "es2022" },
      // bundled fonts live in media/fonts (outside the bundle): keep their url() as written
      { ...common, entryPoints: ["webview/style.css"], outfile: "dist/webview.css", sourcemap: false, external: ["../media/fonts/*"] },
    ];

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
