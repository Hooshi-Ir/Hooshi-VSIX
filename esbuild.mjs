import * as esbuild from "esbuild";

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");
const test = process.argv.includes("--test");

const common = { bundle: true, minify: production, sourcemap: !production, logLevel: "info" };

const builds = test
  ? [
      {
        ...common,
        entryPoints: { sse: "src/sse.ts", text: "src/text.ts", api: "src/api.ts" },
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
      { ...common, entryPoints: ["webview/style.css"], outfile: "dist/webview.css", sourcemap: false },
    ];

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
