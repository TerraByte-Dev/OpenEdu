import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The ChatGPT plan through every path llm.ts offers, as the app calls them. The plan's token source is
// stubbed; the request goes through the real Responses adapter to a stubbed fetch.
vi.mock("@tauri-apps/plugin-http", () => import("./eval/headless/shims/plugin-http"));
vi.mock("./chatgpt-plan/session", () => ({ planAccessToken: async () => "plan-token" }));

import { callLLM, callLLMStructured, callLLMTurn, streamChat, type NeutralMessage, type ProviderToolDef, type LLMTurnEvent } from "./llm";
import type { LLMConfig } from "../types";

const SCHEMA = { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } };
const TOOLS: ProviderToolDef[] = [{ name: "notebook.search", description: "Search notes", parameters: { type: "object", properties: { q: { type: "string" } } } }];
const MSGS: NeutralMessage[] = [{ role: "system", content: "You are a tutor." }, { role: "user", content: "hi" }];
const PLAN = { provider: "openai", model: "gpt-6.1-sol", openaiPlan: true } as LLMConfig;
const sse = (events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

let requests: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
let reply: unknown[] = [];
const original = globalThis.fetch;
beforeEach(() => {
  requests = [];
  globalThis.fetch = (async (input: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
    requests.push({ url: String(input), auth: init?.headers?.Authorization ?? "", body: JSON.parse(String(init?.body)) });
    return new Response(sse(reply), { status: 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = original; });

const text = (t: string) => [{ type: "response.output_text.delta", delta: t }, { type: "response.completed", response: {} }];

describe("OpenAI on a ChatGPT plan", () => {
  it("callLLM, streamChat and callLLMStructured all go to /v1/responses with store off, stream on and no API key", async () => {
    reply = text("ok");
    expect(await callLLM(MSGS, PLAN)).toBe("ok");
    const tokens: string[] = [];
    await new Promise<void>((resolve, reject) =>
      void streamChat({ messages: MSGS, config: PLAN, onToken: (t) => tokens.push(t), onDone: () => resolve(), onError: (e) => reject(new Error(e)) }));
    expect(tokens).toEqual(["ok"]);
    reply = text("{\"ok\":true}");
    expect(await callLLMStructured<{ ok: boolean }>(MSGS, PLAN, { schema: SCHEMA, toolName: "Probe" })).toEqual({ ok: true });
    expect(requests).toHaveLength(3);
    for (const r of requests) {
      expect(r.url).toBe("https://api.openai.com/v1/responses");
      expect(r.auth).toBe("Bearer plan-token");
      expect(r.body).toMatchObject({ model: "gpt-6.1-sol", store: false, stream: true, instructions: "You are a tutor." });
      expect(r.body).not.toHaveProperty("temperature");
      expect(r.body).not.toHaveProperty("messages");
    }
    expect(requests[2].body.text).toEqual({ format: { type: "json_schema", name: "Probe", schema: SCHEMA, strict: true } });
  });

  it("runs the tutor's tool turn: cloud-safe tool names out, the app's names back", async () => {
    reply = [
      { type: "response.output_item.done", item: { type: "function_call", id: "fc", call_id: "call_9", name: "notebook__search", arguments: "{\"q\":\"x\"}" } },
      { type: "response.completed", response: {} },
    ];
    const events: LLMTurnEvent[] = [];
    for await (const ev of callLLMTurn(MSGS, PLAN, { tools: TOOLS, temperature: 0.3 })) events.push(ev);
    expect(events).toEqual([
      { type: "tool_call", id: "call_9", name: "notebook.search", args: { q: "x" } },
      { type: "done", finishReason: "tool_calls" },
    ]);
    expect(requests[0].body.tools).toEqual([{ type: "function", name: "notebook__search", description: "Search notes", parameters: TOOLS[0].parameters }]);
    expect(requests[0].body).not.toHaveProperty("temperature");
  });

  it("keeps a reply that broke off after it started, marked as stalled", async () => {
    reply = [{ type: "response.output_text.delta", delta: "Half an ans" }];
    const events: LLMTurnEvent[] = [];
    for await (const ev of callLLMTurn(MSGS, PLAN)) events.push(ev);
    expect(events).toEqual([{ type: "text", delta: "Half an ans" }, { type: "done", finishReason: "stalled" }]);
  });

  it("an API-key OpenAI config is unchanged", async () => {
    globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
      requests.push({ url: String(input), auth: "", body: JSON.parse(String(init?.body)) });
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    }) as unknown as typeof fetch;
    await callLLM(MSGS, { provider: "openai", model: "gpt-6.1-sol", apiKey: "k" } as LLMConfig);
    expect(requests[0].url).toBe("https://api.openai.com/v1/chat/completions");
  });
});
