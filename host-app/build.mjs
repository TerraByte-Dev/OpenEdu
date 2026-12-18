// Builds the view (one self-contained HTML file) and the Node server that serves it.
import { build } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";

mkdirSync("dist", { recursive: true });
// The page's CSS, taken from the same module the desktop app's saved page uses.
await build({ stdin: { contents: 'export { EXPLAINER_CSS } from "../../src/lib/ask/page-html";', resolveDir: "src", loader: "ts" }, bundle: true, format: "esm", platform: "node", outfile: "dist/css.mjs" });
const { EXPLAINER_CSS } = await import("./dist/css.mjs");
const view = await build({ entryPoints: ["src/view.ts"], bundle: true, format: "iife", minify: true, write: false, target: "es2020" });
const js = view.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
writeFileSync("dist/view.html", `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>${EXPLAINER_CSS}
body{background:transparent}main{padding:4px 2px}
h2+ul li button{all:unset;cursor:pointer;color:var(--accent);text-decoration:underline}</style></head>
<body><main><p class="note">Waiting for the explainer…</p></main>
<script>${js}</script></body></html>`);
await build({ entryPoints: ["src/node.ts"], bundle: true, platform: "node", format: "esm", outfile: "dist/server.js", loader: { ".html": "text" }, target: "node20" });
// For the tests and the browser check: the server factory and the shared fixtures as plain modules.
await build({ entryPoints: ["src/server.ts"], bundle: true, platform: "node", format: "esm", outfile: "dist/server-lib.mjs", target: "node20", packages: "external" });
await build({ entryPoints: ["../src/lib/ask/fixtures.ts"], bundle: true, platform: "node", format: "esm", outfile: "dist/fixtures.mjs" });
console.log("built dist/view.html and dist/server.js");
