// Run the server locally: `npm run build && npm start`, then point an MCP host at http://localhost:8787/mcp.
import { createServer as createHttpServer } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createHandler } from "./server";
import viewHtml from "../dist/view.html";

const port = Number(process.env.PORT ?? 8787);
const mcp = toNodeHandler(createHandler(viewHtml));
createHttpServer((req, res) => {
  if (req.url?.startsWith("/mcp")) return void mcp(req, res);
  res.writeHead(404).end();
}).listen(port, () => console.log(`OpenEdu explainer MCP server on http://localhost:${port}/mcp`));
