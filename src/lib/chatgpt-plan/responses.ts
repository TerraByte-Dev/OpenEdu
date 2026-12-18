// The Responses API calls a ChatGPT plan makes (POST /v1/responses, store false, stream true), shaped
// from the app's neutral messages, and the stream read back into the events llm.ts already speaks.
//
// The plan accepts only what OpenAI's guide documents, so the body holds only model, instructions, input,
// store, stream and, where needed, function tools or a JSON schema for the reply. No temperature and no
// token cap: an unsupported field is a hard error here (subscription_sharing_unsupported_capability), and
// callLLMStructured's own checks already bound what comes back.
//
// Pure apart from the fetch it is handed (llm.ts passes Tauri's), so the tests drive it with a stub.

import { PlanError, planError, RESPONSES_URL } from "./protocol";

export interface PlanMessage {
  role: string;
  content: string;
  tool_calls?: Array<{ id: string; name: string; args?: unknown }>;
  tool_call_id?: string;
}

export interface PlanTool { name: string; description?: string; parameters: unknown }

export interface PlanRequest {
  model: string;
  messages: PlanMessage[];
  tools?: PlanTool[];
  /** Ask for JSON matching this schema (strict). */
  schema?: { name: string; schema: object };
}

/** The request body. Every system message joins the instructions (the kernel adds one mid-history when it trims). */
export function responsesBody(r: PlanRequest): Record<string, unknown> {
  const instructions = r.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const input: Array<Record<string, unknown>> = [];
  for (const m of r.messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      input.push({ type: "function_call_output", call_id: m.tool_call_id ?? "", output: m.content });
      continue;
    }
    if (m.role === "assistant" && m.tool_calls?.length) {
      if (m.content) input.push({ role: "assistant", content: m.content });
      for (const tc of m.tool_calls) {
        input.push({ type: "function_call", call_id: tc.id, name: tc.name, arguments: JSON.stringify(tc.args ?? {}) });
      }
      continue;
    }
    input.push({ role: m.role === "assistant" ? "assistant" : "user", content: m.content });
  }
  const body: Record<string, unknown> = { model: r.model, input, store: false, stream: true };
  if (instructions) body.instructions = instructions;
  if (r.tools?.length) {
    body.tools = r.tools.map((t) => ({ type: "function", name: t.name, description: t.description ?? "", parameters: t.parameters }));
    body.tool_choice = "auto";
  }
  if (r.schema) body.text = { format: { type: "json_schema", name: r.schema.name, schema: r.schema.schema, strict: true } };
  return body;
}

export type PlanEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: unknown }
  | { type: "done"; finishReason: "stop" | "tool_calls" | "length" };

interface StreamState { calls: Map<string, { callId: string; name: string; args: string }>; sawCall: boolean; finished: boolean }

export const newStreamState = (): StreamState => ({ calls: new Map(), sawCall: false, finished: false });

/**
 * One server-sent event in, the app's events out. response.completed is the only success; failed,
 * incomplete (other than running out of room) and error events throw a PlanError.
 */
export function reduceEvent(ev: Record<string, unknown>, st: StreamState): PlanEvent[] {
  const type = String(ev.type ?? "");
  const item = ev.item as { type?: string; id?: string; call_id?: string; name?: string; arguments?: string } | undefined;
  switch (type) {
    case "response.output_text.delta":
      return typeof ev.delta === "string" && ev.delta ? [{ type: "text", delta: ev.delta }] : [];
    case "response.output_item.added":
      if (item?.type === "function_call" && item.id) st.calls.set(item.id, { callId: item.call_id ?? item.id, name: item.name ?? "", args: item.arguments ?? "" });
      return [];
    case "response.function_call_arguments.delta": {
      const c = st.calls.get(String(ev.item_id ?? ""));
      if (c && typeof ev.delta === "string") c.args += ev.delta;
      return [];
    }
    case "response.output_item.done": {
      if (item?.type !== "function_call") return [];
      const c = st.calls.get(item.id ?? "") ?? { callId: item.call_id ?? item.id ?? "", name: "", args: "" };
      st.calls.delete(item.id ?? "");
      st.sawCall = true;
      const raw = item.arguments ?? c.args;
      let args: unknown = {};
      try { args = raw ? JSON.parse(raw) : {}; } catch { args = {}; }
      return [{ type: "tool_call", id: item.call_id ?? c.callId, name: item.name ?? c.name, args }];
    }
    case "response.completed":
      st.finished = true;
      return [{ type: "done", finishReason: st.sawCall ? "tool_calls" : "stop" }];
    case "response.incomplete": {
      const reason = (ev.response as { incomplete_details?: { reason?: string } } | undefined)?.incomplete_details?.reason;
      st.finished = true;
      if (reason === "max_output_tokens") return [{ type: "done", finishReason: "length" }];
      throw new PlanError(`ChatGPT stopped before finishing${reason ? ` (${reason})` : ""}. Try again.`, reason ?? "incomplete");
    }
    case "response.failed": {
      const error = (ev.response as { error?: unknown } | undefined)?.error;
      throw planError(200, { error });
    }
    case "error":
      throw planError(200, { error: { code: ev.code, message: ev.message, param: ev.param } });
  }
  return [];
}

/** Splits a byte stream's text into SSE data payloads (JSON per event). */
export class SseReader {
  private buf = "";
  push(text: string): Array<Record<string, unknown>> {
    this.buf += text;
    const out: Array<Record<string, unknown>> = [];
    let i: number;
    while ((i = this.buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = this.buf.slice(0, i);
      this.buf = this.buf.slice(i).replace(/^\r?\n\r?\n/, "");
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") continue;
      try { out.push(JSON.parse(data)); } catch { /* not JSON: skip */ }
    }
    return out;
  }
}

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<Response>;

/**
 * Run one request and yield its events. Throws PlanError on a refused request, a failed stream, or a
 * stream that ended without response.completed. Returns quietly when `signal` aborts.
 */
export async function* streamResponses(req: PlanRequest, token: string, fetchFn: FetchFn, signal?: AbortSignal): AsyncGenerator<PlanEvent> {
  const res = await fetchFn(RESPONSES_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}`, "Origin": "" },
    body: JSON.stringify(responsesBody(req)),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    throw planError(res.status, json);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new PlanError("ChatGPT sent no reply stream.", "no_stream");
  const decoder = new TextDecoder();
  const sse = new SseReader();
  const st = newStreamState();
  while (true) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try { chunk = await reader.read(); } catch (e) { if (signal?.aborted) return; throw e; }
    if (chunk.done) break;
    for (const ev of sse.push(decoder.decode(chunk.value, { stream: true }))) {
      for (const out of reduceEvent(ev, st)) yield out;
      if (st.finished) { void reader.cancel().catch(() => {}); return; }
    }
  }
  if (signal?.aborted) return;
  if (!st.finished) throw new PlanError("ChatGPT's reply broke off before it finished. Try again.", "interrupted");
}

/** Run a request to the end and return its text (callLLM, structured calls). */
export async function collectText(req: PlanRequest, token: string, fetchFn: FetchFn, signal?: AbortSignal): Promise<string> {
  let text = "";
  for await (const ev of streamResponses(req, token, fetchFn, signal)) if (ev.type === "text") text += ev.delta;
  return text;
}
