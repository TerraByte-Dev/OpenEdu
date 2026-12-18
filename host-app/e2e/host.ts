// A minimal MCP Apps host for the browser check: draws the view in a sandboxed frame, as Claude and ChatGPT
// do, and hands it the tool input and result over the official AppBridge.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";

declare global { interface Window { show: (html: string, args: unknown, result: unknown) => Promise<void>; sent: unknown[] } }
window.sent = [];
window.show = async (html, args, result) => {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.style.cssText = "width:760px;height:1500px;border:1px solid #ccc";
  document.body.appendChild(frame);
  const bridge = new AppBridge(null, { name: "TestHost", version: "1" }, { openLinks: {}, logging: {} });
  bridge.onmessage = async (p) => { window.sent.push(p); return {}; };
  bridge.oninitialized = () => {
    void bridge.sendToolInput({ arguments: args as Record<string, unknown> });
    void bridge.sendToolResult(result as never);
  };
  // Listen before the view loads: it says hello as soon as its script runs.
  await bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!));
  frame.srcdoc = html;
  await new Promise((r) => frame.addEventListener("load", r, { once: true }));
};
