// The MCP server: one tool, `explain`, and the view it opens. Web-standard (a fetch handler), so it runs
// under Node (src/node.ts), Cloudflare Workers or any host with Request/Response. No model calls, no
// storage, no accounts: the host's model fills the fields and the host pays for it.

import { McpServer, createMcpHandler, fromJsonSchema } from "@modelcontextprotocol/server";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { Explainer } from "../../src/lib/ask/explainer";
import { EXPLAIN_TOOL_DESCRIPTION, HOST_INPUT_SCHEMA, explain, fixMessage } from "./explain";

export const VIEW_URI = "ui://openedu/explainer.html";

export function createServer(viewHtml: string): McpServer {
  const server = new McpServer({ name: "openedu", version: "0.1.0" });

  registerAppTool(
    server,
    "explain",
    {
      title: "Interactive explainer",
      description: EXPLAIN_TOOL_DESCRIPTION,
      inputSchema: fromJsonSchema<Partial<Explainer>>(HOST_INPUT_SCHEMA as never),
      annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
      _meta: { ui: { resourceUri: VIEW_URI } },
    },
    async (args: Partial<Explainer>) => {
      const r = explain(args);
      if (!r.ok) return { isError: true, content: [{ type: "text", text: fixMessage(r.issues) }] };
      return { content: [{ type: "text", text: r.summary }], structuredContent: { explainer: r.explainer } };
    },
  );

  registerAppResource(server, "OpenEdu explainer", VIEW_URI, { description: "An interactive explainer drawn from typed fields." },
    async () => ({ contents: [{ uri: VIEW_URI, mimeType: RESOURCE_MIME_TYPE, text: viewHtml }] }));

  return server;
}

export function createHandler(viewHtml: string) {
  return createMcpHandler(() => createServer(viewHtml));
}
