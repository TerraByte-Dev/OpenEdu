// Browser check: the real server's tool result, drawn in the real view inside a sandboxed frame.
import { build } from "esbuild";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? "playwright");
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const { createHandler } = await import("../dist/server-lib.mjs");
const viewHtml = readFileSync("dist/view.html", "utf8");
const fixtures = await import("../dist/fixtures.mjs");
const mcp = toNodeHandler(createHandler(viewHtml));
const http = createServer((q, s) => void mcp(q, s)); await new Promise((r) => http.listen(0, r));
const client = new Client({ name: "e2e", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.address().port}/mcp`)));
const view = (await client.readResource({ uri: "ui://openedu/explainer.html" })).contents[0].text;

const hostJs = (await build({ entryPoints: ["e2e/host.ts"], bundle: true, format: "iife", write: false })).outputFiles[0].text;
const b = await chromium.launch(); const shots = process.argv[2] ?? "dist";
const errs = [];
for (const [name, ex] of [["kinetic", fixtures.KINETIC], ["animals", fixtures.ANIMALS], ["equation", fixtures.EQUATION], ["match", fixtures.CELL_PARTS], ["quiz", fixtures.PLANETS], ["cards", fixtures.FRENCH_DAYS]]) {
  const result = await client.callTool({ name: "explain", arguments: ex });
  const p = await b.newPage({ viewport: { width: 800, height: 1600 }, deviceScaleFactor: 2 });
  p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
  await p.setContent(`<!DOCTYPE html><html><body style="margin:16px;background:#f4f1ea"><script>${hostJs}</script></body></html>`);
  await p.evaluate(([h, a, r]) => window.show(h, a, r), [view, ex, result]);
  const f = p.frameLocator("iframe");
  try { await f.locator("h1").waitFor({ timeout: 8000 }); } catch (e) { console.log("frame body:", (await f.locator("main").innerHTML()).slice(0, 300)); console.log("errors so far:", errs); throw e; }
  if (name === "kinetic") {
    await f.locator('input[name="v"]').fill("20");
    console.log("kinetic result:", await f.locator(".out b").textContent());
  }
  if (name === "animals") {
    const rows = f.locator(".grp"); const n = await rows.count();
    for (let i = 0; i < n; i++) { const t = await rows.nth(i).locator("span").first().textContent(); const g = /Whale|Bat|Platypus|Dolphin|Human|Dog/i.test(t) ? 0 : 1; await rows.nth(i).locator(`button[data-g="${g}"]`).click(); }
    await f.locator("[data-check]").click(); console.log("animals:", await f.locator(".groups .result").textContent());
    const deeper = f.locator("h2:has-text('Go deeper') + ul li button").first();
    if (await deeper.count()) { await deeper.click(); await p.waitForTimeout(300); console.log("sent to chat:", JSON.stringify(await p.evaluate(() => window.sent))); }
  }
  if (name === "equation") { await f.locator(".wk button").first().click(); await f.locator(".wk button").first().click(); }
  if (name === "match") {
    for (let i = 0; i < 4; i++) { await f.locator(`[data-t="${i}"]`).click(); await f.locator(`[data-m="${i}"]`).click(); }
    console.log("match:", await f.locator(".match-result").textContent());
  }
  if (name === "quiz") {
    for (let i = 0; i < 3; i++) { const q = f.locator(".q").nth(i); await q.locator(".opts button").nth(Number(await q.getAttribute("data-key"))).click(); await q.locator("[data-nextq]").click(); }
    console.log("quiz:", await f.locator(".quiz .end b").textContent());
  }
  if (name === "cards") { await f.locator(".card").click(); console.log("card back:", await f.locator(".card b").textContent()); }
  await p.screenshot({ path: `${shots}/host-${name}.png`, fullPage: true });
  await p.close();
}
console.log("errors:", errs);
await b.close(); await client.close(); http.close();
