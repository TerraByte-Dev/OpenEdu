import { describe, expect, it } from "vitest";
import { PlanError } from "./protocol";
import { SseReader, collectText, responsesBody, streamResponses, type PlanEvent } from "./responses";

const sse = (events: unknown[]) => events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join("");
function stub(body: string, status = 200) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const fn = async (url: string, init: { headers: Record<string, string>; body: string }) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    // Split mid-event, as a real stream may.
    const bytes = new TextEncoder().encode(body);
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes.slice(0, 7)); c.enqueue(bytes.slice(7)); c.close(); } });
    return new Response(status === 200 ? stream : body, { status });
  };
  return { fn, calls };
}
async function all(gen: AsyncGenerator<PlanEvent>) { const out: PlanEvent[] = []; for await (const e of gen) out.push(e); return out; }

describe("responsesBody", () => {
  it("sends only the documented fields, store off and stream on", () => {
    const b = responsesBody({ model: "gpt-6.1-sol", messages: [{ role: "system", content: "Be kind." }, { role: "user", content: "hi" }, { role: "system", content: "Older turns trimmed." }] });
    expect(b).toEqual({ model: "gpt-6.1-sol", instructions: "Be kind.\n\nOlder turns trimmed.", input: [{ role: "user", content: "hi" }], store: false, stream: true });
  });
  it("turns tool calls and results into Responses items, and a schema into text.format", () => {
    const b = responsesBody({
      model: "m",
      messages: [
        { role: "user", content: "find it" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "notebook_search", args: { q: "x" } }] },
        { role: "tool", content: "found", tool_call_id: "c1" },
      ],
      tools: [{ name: "notebook_search", description: "Search", parameters: { type: "object" } }],
      schema: { name: "Out", schema: { type: "object" } },
    });
    expect(b.input).toEqual([
      { role: "user", content: "find it" },
      { type: "function_call", call_id: "c1", name: "notebook_search", arguments: "{\"q\":\"x\"}" },
      { type: "function_call_output", call_id: "c1", output: "found" },
    ]);
    expect(b.tools).toEqual([{ type: "function", name: "notebook_search", description: "Search", parameters: { type: "object" } }]);
    expect(b.text).toEqual({ format: { type: "json_schema", name: "Out", schema: { type: "object" }, strict: true } });
    expect(b).not.toHaveProperty("temperature");
  });
});

describe("streamResponses", () => {
  it("streams text to response.completed with the bearer token", async () => {
    const { fn, calls } = stub(sse([
      { type: "response.created" },
      { type: "response.output_text.delta", delta: "Hel" },
      { type: "response.output_text.delta", delta: "lo" },
      { type: "response.completed", response: { status: "completed" } },
    ]));
    expect(await collectText({ model: "m", messages: [{ role: "user", content: "hi" }] }, "tok", fn)).toBe("Hello");
    expect(calls[0].url).toBe("https://api.openai.com/v1/responses");
    expect(calls[0].headers.Authorization).toBe("Bearer tok");
  });
  it("assembles a function call from its argument deltas", async () => {
    const { fn } = stub(sse([
      { type: "response.output_item.added", item: { type: "function_call", id: "fc1", call_id: "call_1", name: "notebook_search", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc1", delta: "{\"q\":" },
      { type: "response.function_call_arguments.delta", item_id: "fc1", delta: "\"cells\"}" },
      { type: "response.output_item.done", item: { type: "function_call", id: "fc1", call_id: "call_1", name: "notebook_search" } },
      { type: "response.completed", response: {} },
    ]));
    expect(await all(streamResponses({ model: "m", messages: [] }, "t", fn))).toEqual([
      { type: "tool_call", id: "call_1", name: "notebook_search", args: { q: "cells" } },
      { type: "done", finishReason: "tool_calls" },
    ]);
  });
  it("stops on a failed stream with the plan's own message", async () => {
    const { fn } = stub(sse([
      { type: "response.output_text.delta", delta: "Par" },
      { type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } },
    ]));
    await expect(collectText({ model: "m", messages: [] }, "t", fn)).rejects.toThrow(/settings\/usage/);
  });
  it("treats a stream that ends without response.completed as an error", async () => {
    const { fn } = stub(sse([{ type: "response.output_text.delta", delta: "Par" }]));
    const err = await collectText({ model: "m", messages: [] }, "t", fn).catch((e) => e);
    expect(err).toBeInstanceOf(PlanError);
    expect((err as PlanError).code).toBe("interrupted");
  });
  it("reads a refused request's error code", async () => {
    const { fn } = stub(JSON.stringify({ error: { code: "subscription_sharing_user_not_eligible" } }), 403);
    await expect(collectText({ model: "m", messages: [] }, "t", fn)).rejects.toThrow(/Plus or Pro/);
  });
  it("marks running out of room as length, not an error", async () => {
    const { fn } = stub(sse([{ type: "response.output_text.delta", delta: "a" }, { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }]));
    expect((await all(streamResponses({ model: "m", messages: [] }, "t", fn))).slice(-1)[0]).toEqual({ type: "done", finishReason: "length" });
  });
});

describe("SseReader", () => {
  it("joins events split across chunks and skips non-JSON", () => {
    const r = new SseReader();
    expect(r.push("data: {\"a\":")).toEqual([]);
    expect(r.push("1}\r\n\r\ndata: [DONE]\n\ndata: nope\n\n")).toEqual([{ a: 1 }]);
  });
});
