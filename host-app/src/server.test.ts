// The real server over HTTP, through the official MCP client: the tool is listed with its view, a good
// explainer comes back for the view to draw, a broken one comes back as an error the host's model can fix,
// and the view resource is the MCP Apps HTML.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createHandler, VIEW_URI } from "./server";
import { KINETIC } from "../../src/lib/ask/fixtures";

let http: Server;
let client: Client;

beforeAll(async () => {
  const mcp = toNodeHandler(createHandler("<!DOCTYPE html><html><body><main></main></body></html>"));
  http = createHttpServer((req, res) => void mcp(req, res));
  await new Promise<void>((r) => http.listen(0, r));
  const port = (http.address() as { port: number }).port;
  client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
});
afterAll(async () => { await client.close(); http.close(); });

describe("the explainer MCP server", () => {
  it("lists explain with its view", async () => {
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "explain")!;
    expect(t).toBeDefined();
    expect((t._meta as { ui?: { resourceUri?: string } }).ui?.resourceUri).toBe(VIEW_URI);
    expect((t.inputSchema as { required: string[] }).required).toContain("check");
  });

  it("returns a checked explainer for the view, and a fix list for a broken one", async () => {
    const ok = await client.callTool({ name: "explain", arguments: KINETIC as unknown as Record<string, unknown> });
    expect(ok.isError).toBeFalsy();
    expect((ok.structuredContent as { explainer: { title: string } }).explainer.title).toBe(KINETIC.title);
    const bad = await client.callTool({ name: "explain", arguments: { ...KINETIC, slider: { ...KINETIC.slider, formula: "m * speed" } } as unknown as Record<string, unknown> });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.content)).toContain("call explain again");
  });

  it("serves the view as an MCP App resource", async () => {
    const r = await client.readResource({ uri: VIEW_URI });
    expect(r.contents[0].mimeType).toBe("text/html;profile=mcp-app");
  });
});
