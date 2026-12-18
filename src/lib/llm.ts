import { fetch } from "@tauri-apps/plugin-http";
import type { LLMConfig, ModelTier } from "../types";
import { repairLatexInValue, sanitizeJsonEscapes, tryParseJsonLenient } from "./json-lenient";
import { OLLAMA_ADDRESS_NOT_ALLOWED } from "./ollama-guide";
import { collectText, streamResponses, type PlanMessage, type PlanRequest } from "./chatgpt-plan/responses";

// ─── ChatGPT plan (OpenAI with Sign in with ChatGPT, src/lib/chatgpt-plan/) ─────
// The plan's token comes from session.ts, loaded on first use so nothing here touches its store before
// a plan request is made.
async function planToken(): Promise<string> {
  const { planAccessToken } = await import("./chatgpt-plan/session");
  return planAccessToken();
}
const planFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) =>
  fetch(url, init) as unknown as Promise<Response>;
async function planRun(req: PlanRequest, signal?: AbortSignal) {
  return { token: await planToken(), req, signal };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
// Strip trailing slashes so we never build double-slash paths like /api//tags
function normalizeBase(url: string): string {
  return url.replace(/\/+$/, "");
}

// Small local models reason by default now — qwen3.5 and its neighbours emit a `thinking` field and
// only then the answer. On a structured or tool-calling call that is pure cost, and it fails in the
// worst possible way: the model spends the entire window thinking, Ollama returns `content: ""` with
// `done_reason: "length"`, and the empty string reads here as malformed JSON. `preflightStructuredOutput`
// then reports a perfectly good model as incompatible.
//
// Measured on qwen3.5:0.8b with OpenEdu's own preflight probe: 8,168 tokens and an empty string with
// thinking on; 20 tokens and valid JSON in 0.39s with `think: false`. Same shape as the num_ctx bug in
// #86 — a field we never sent, so the server chose its own default and the failure surfaced as a
// model-quality problem. Chat is the one place reasoning may earn its cost; every path below is not chat.
const OLLAMA_THINK_OFF = { think: false } as const;

// sanitizeJsonEscapes / tryParseJsonLenient live in the Tauri-free json-lenient.ts.
export { sanitizeJsonEscapes };

// ─── Logger ──────────────────────────────────────────────────────────────────
// Structured debug log — visible in Tauri's DevTools console and tagged clearly.
export const log = {
  info:  (tag: string, msg: string, data?: unknown) => console.log(`[OpenEdu:${tag}]`, msg, data ?? ""),
  warn:  (tag: string, msg: string, data?: unknown) => console.warn(`[OpenEdu:${tag}]`, msg, data ?? ""),
  error: (tag: string, msg: string, data?: unknown) => console.error(`[OpenEdu:${tag}]`, msg, data ?? ""),
};

// ─── Types ────────────────────────────────────────────────────────────────────
interface ChatPayload {
  messages: Array<{ role: string; content: string }>;
  config: LLMConfig;
  onToken: (token: string) => void;
  onDone: (fullText: string) => void;
  onError: (error: string) => void;
  signal?: AbortSignal;
}

// ─── Public: streaming chat ───────────────────────────────────────────────────
export async function streamChat({ messages, config, onToken, onDone, onError, signal }: ChatPayload) {
  log.info("streamChat", `provider=${config.provider} model=${config.model} msgs=${messages.length}`);
  try {
    if (config.provider === "ollama") {
      await streamOllama(messages, config, onToken, onDone, onError, signal);
    } else if (config.provider === "openai" && config.openaiPlan) {
      let full = "";
      for await (const ev of streamResponses({ model: config.model, messages }, await planToken(), planFetch, signal)) {
        if (ev.type === "text") { full += ev.delta; onToken(ev.delta); }
      }
      if (signal?.aborted) return;
      onDone(full);
    } else if (config.provider === "openai") {
      await streamOpenAI(messages, config, onToken, onDone, onError, signal);
    } else if (config.provider === "anthropic") {
      await streamAnthropic(messages, config, onToken, onDone, onError, signal);
    } else {
      onError(`Unknown provider "${config.provider}" — check Settings.`);
    }
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") return; // user cancelled
    const msg = networkAwareMessage(e);
    log.error("streamChat", "Unhandled exception", e);
    onError(msg);
  }
}

// ─── Ollama streaming ─────────────────────────────────────────────────────────
async function streamOllama(
  messages: Array<{ role: string; content: string }>,
  config: LLMConfig,
  onToken: (token: string) => void,
  onDone: (fullText: string) => void,
  onError: (error: string) => void,
  signal?: AbortSignal,
) {
  const baseUrl = normalizeBase(config.ollamaUrl || "http://127.0.0.1:11434");
  const url = `${baseUrl}/api/chat`;
  log.info("streamOllama", `POST ${url} model=${config.model}`);

  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Origin": "", // suppress tauri-plugin-http injected Origin header (breaks Ollama CORS)
      },
      // The FOURTH Ollama path, and the one that matters most: curriculum.ts:553 and quiz.ts:758
      // route here via callLLMStreaming whenever an onChunk is supplied, which the Dashboard always
      // does. #110 patched the other three and missed this one, so every course generation's
      // pedagogy step still ran un-patched — and the loop below only reads message.content, so a
      // reasoning model produced an EMPTY instruction that was saved with no error thrown.
      // num_ctx too: the course build's pedagogy step comes through here, and a request at another
      // window reloads the model (store.ts getOllamaNumCtx).
      body: JSON.stringify({
        model: config.model, messages, stream: true, keep_alive: OLLAMA_KEEP_ALIVE, ...OLLAMA_THINK_OFF,
        ...(config.contextTokens ? { options: { num_ctx: Math.floor(config.contextTokens) } } : {}),
      }),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) return;
    const msg = ollamaUnreachable(baseUrl, e);
    log.error("streamOllama", msg, e);
    onError(msg);
    return;
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let msg = `Ollama error ${response.status}: ${text || "unknown"}. `;
    if (response.status === 404) {
      msg += `Model "${config.model}" not found — run: ollama pull ${config.model}`;
    } else {
      msg += "Is Ollama running? Try clicking Refresh in Settings.";
    }
    log.error("streamOllama", msg);
    onError(msg);
    return;
  }

  const reader = response.body?.getReader();
  if (!reader) { onError("Ollama returned no response stream."); return; }

  const decoder = new TextDecoder();
  let fullText = "";
  let sawThinking = false;
  // Buffer incomplete lines — NDJSON chunks may split across reads
  let lineBuffer = "";

  while (true) {
    if (signal?.aborted) { reader.cancel(); return; }
    const { done, value } = await reader.read();
    if (done) break;
    lineBuffer += decoder.decode(value, { stream: true });
    const lines = lineBuffer.split("\n");
    lineBuffer = lines.pop() ?? ""; // last entry may be incomplete — keep buffered
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const json = JSON.parse(line);
        if (json.error) {
          log.error("streamOllama", "Error in stream", json.error);
          onError(`Ollama error: ${json.error} — is the model "${config.model}" downloaded?`);
          return;
        }
        if (json.message?.content) {
          fullText += json.message.content;
          onToken(json.message.content);
        } else if (json.message?.thinking) {
          // Reasoning tokens are not the answer. Count them so a model that ignores think:false
          // ends in a diagnosable error rather than silently returning "" — the caller saves this
          // string straight into tutor_instructions.
          sawThinking = true;
        }
      } catch { /* partial JSON — skip */ }
    }
  }
  if (signal?.aborted) return;
  log.info("streamOllama", `Done — ${fullText.length} chars`);
  // A reasoning model that ignored think:false yields reasoning and no answer. Returning "" here
  // is the silent failure: curriculum.ts saves it straight into tutor_instructions and the course
  // looks generated. Fail loudly instead.
  if (!fullText.trim() && sawThinking) {
    onError(
      `Ollama model "${config.model}" returned reasoning but no answer. It may not honour ` +
      `think:false — try a different model for generation.`,
    );
    return;
  }
  onDone(fullText);
}

// ─── OpenAI streaming ─────────────────────────────────────────────────────────
async function streamOpenAI(
  messages: Array<{ role: string; content: string }>,
  config: LLMConfig,
  onToken: (token: string) => void,
  onDone: (fullText: string) => void,
  onError: (error: string) => void,
  signal?: AbortSignal,
) {
  if (!config.apiKey) {
    onError("OpenAI API key not set — go to Settings and add your key.");
    return;
  }

  log.info("streamOpenAI", `model=${config.model} msgs=${messages.length}`);

  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${config.apiKey}`,
        "Origin": "", // suppress tauri-plugin-http injected Origin header
      },
      body: JSON.stringify({ model: config.model, messages, stream: true, ...openAIRequestFields(config.model) }),
      signal,
    });
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") return;
    const msg = networkAwareMessage(e);
    log.error("streamOpenAI", "Network error", e);
    onError(msg);
    return;
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const err = friendlyHttpError("OpenAI", response.status, text);
    log.error("streamOpenAI", err.message, { status: response.status, body: text });
    onError(err.message);
    return;
  }

  const reader = response.body?.getReader();
  if (!reader) { onError("OpenAI returned no response stream."); return; }

  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    if (signal?.aborted) { reader.cancel(); return; }
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    for (const line of chunk.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6);
      if (data === "[DONE]") continue;
      try {
        const json = JSON.parse(data);
        const token = json.choices?.[0]?.delta?.content;
        if (token) {
          fullText += token;
          onToken(token);
        }
      } catch { /* partial line */ }
    }
  }
  if (signal?.aborted) return;
  log.info("streamOpenAI", `Done — ${fullText.length} chars`);
  onDone(fullText);
}

// ─── Anthropic streaming ──────────────────────────────────────────────────────
async function streamAnthropic(
  messages: Array<{ role: string; content: string }>,
  config: LLMConfig,
  onToken: (token: string) => void,
  onDone: (fullText: string) => void,
  onError: (error: string) => void,
  signal?: AbortSignal,
) {
  if (!config.apiKey) {
    onError("Anthropic API key not set — go to Settings and add your key.");
    return;
  }

  log.info("streamAnthropic", `model=${config.model} msgs=${messages.length}`);

  const systemMsg = messages.find((m) => m.role === "system");
  const chatMsgs = messages.filter((m) => m.role !== "system");

  const body: Record<string, unknown> = {
    model: config.model,
    max_tokens: 8096,
    stream: true,
    messages: chatMsgs,
    ...anthropicRequestFields(config.model),
  };
  if (systemMsg) body.system = systemMsg.content;

  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": config.apiKey,
        "anthropic-version": "2023-06-01",
        "Origin": "", // suppress tauri-plugin-http injected Origin header
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") return;
    const msg = networkAwareMessage(e);
    log.error("streamAnthropic", "Network error", e);
    onError(msg);
    return;
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const err = friendlyHttpError("Anthropic", response.status, text);
    log.error("streamAnthropic", err.message, { status: response.status, body: text });
    onError(err.message);
    return;
  }

  const reader = response.body?.getReader();
  if (!reader) { onError("Anthropic returned no response stream."); return; }

  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    if (signal?.aborted) { reader.cancel(); return; }
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    for (const line of chunk.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      try {
        const json = JSON.parse(line.slice(6));
        if (json.type === "content_block_delta" && json.delta?.text) {
          fullText += json.delta.text;
          onToken(json.delta.text);
        }
        if (json.type === "error") {
          log.error("streamAnthropic", "Stream error event", json.error);
          onError(`Anthropic stream error: ${json.error?.message ?? "unknown"}`);
          return;
        }
      } catch { /* partial line */ }
    }
  }
  if (signal?.aborted) return;
  log.info("streamAnthropic", `Done — ${fullText.length} chars`);
  onDone(fullText);
}

// ─── Error helpers ────────────────────────────────────────────────────────────
function friendlyHttpError(provider: string, status: number, body: string): Error {
  let detail = body;
  try {
    const json = JSON.parse(body);
    detail = json.error?.message ?? json.message ?? body;
  } catch { /* use raw body */ }

  if (status === 429) {
    const url = provider.toLowerCase() === "openai" ? "platform.openai.com" : "console.anthropic.com";
    return new Error(
      `Rate limit hit (${provider}). Your API key has reached its request limit — wait a minute and try again, or upgrade your plan at ${url}.`
    );
  }
  if (status === 401) {
    return new Error(`Invalid API key (${provider}). Double-check the key in Settings — it may be expired or incorrect.`);
  }
  if (status === 403) {
    return new Error(`Access denied (${provider}). Your key doesn't have permission to use this model. Check your plan at ${provider.toLowerCase() === "openai" ? "platform.openai.com" : "console.anthropic.com"}.`);
  }
  if (status === 404) {
    return new Error(`Model not found (${provider}): "${detail}". The selected model may not exist or has been deprecated — try a different model in Settings.`);
  }
  if (status === 500 || status === 503) {
    return new Error(`${provider} is having server issues (${status}). This is their problem, not yours — try again in a minute.`);
  }
  return new Error(`${provider} error ${status}: ${detail}`);
}

// tauri-plugin-http's refusal of an address its allow-list does not name (another port, another
// computer): "url not allowed on the configured scope: http://127.0.0.1:11435/api/tags". The request is
// never sent, so the address is what to fix (ollama-guide.ts ollamaAddressAllowed). Only the app's plugin
// says it: the headless eval's shim has no allow-list.
const SCOPE_REFUSED = /not allowed on the configured scope/i;
const scopeRefused = (e: unknown) => SCOPE_REFUSED.test(e instanceof Error ? e.message : String(e ?? ""));

// A throw from fetch to the Ollama URL always means Ollama can't be reached (HTTP errors come back
// as !response.ok), so Ollama calls use this instead of guessing from the error text, except for the
// plugin's refusal of the address (`e`, scopeRefused).
function ollamaUnreachable(base: string, e?: unknown): string {
  if (scopeRefused(e)) return OLLAMA_ADDRESS_NOT_ALLOWED;
  return /^https?:\/\/(localhost|127\.|\[::1\])/i.test(base)
    ? "Ollama, the program that runs the tutor, isn't running on this computer. Start Ollama, then try again."
    : `Ollama isn't answering at ${base}. Check that the computer running it is on and Ollama is started.`;
}

// tauri-plugin-http rejects with reqwest's bare "error sending request for url (...)".
function networkAwareMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("network") || msg.includes("connect") || msg.includes("ECONNREFUSED") || msg.includes("fetch") || msg.includes("error sending request")) {
    return "Network error — check your internet connection and try again.";
  }
  return msg;
}

// ─── Fetch with retry (429 backoff) ──────────────────────────────────────────
async function fetchWithRetry(
  url: string,
  options: Parameters<typeof fetch>[1],
  maxRetries = 2,
): Promise<Awaited<ReturnType<typeof fetch>>> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetch(url, options);
    } catch (e) {
      // An aborted call is not a network error: sending it again would only fail again after the back-off.
      if (attempt === maxRetries || options?.signal?.aborted) throw e;
      log.warn("fetchWithRetry", `Network error on attempt ${attempt + 1}, retrying...`, e);
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    if (response.status !== 429 || attempt === maxRetries) return response;
    const waitMs = 5000 * (attempt + 1);
    log.warn("fetchWithRetry", `429 on attempt ${attempt + 1}, waiting ${waitMs}ms`);
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return fetch(url, options);
}

// ─── Public: streaming with accumulation (for curriculum generation with live output) ─
export function callLLMStreaming(
  messages: Array<{ role: string; content: string }>,
  config: LLMConfig,
  onChunk: (token: string) => void,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    streamChat({
      messages,
      config,
      onToken: onChunk,
      onDone: resolve,
      onError: (e) => reject(new Error(e)),
    });
  });
}

// ─── Public: non-streaming (for curriculum/quiz generation) ──────────────────
/**
 * `signal` stops the call (the post-turn knowledge reflection is stopped when the learner's next turn
 * starts). `numPredict` caps an Ollama reply below the window (ollamaMaxPredict); unset, Ollama decides.
 */
export async function callLLM(
  messages: Array<{ role: string; content: string }>,
  config: LLMConfig,
  opts: { signal?: AbortSignal; numPredict?: number } = {},
): Promise<string> {
  const { signal, numPredict } = opts;
  log.info("callLLM", `provider=${config.provider} model=${config.model}`);

  if (config.provider === "ollama") {
    const baseUrl = normalizeBase(config.ollamaUrl || "http://127.0.0.1:11434");
    const url = `${baseUrl}/api/chat`;
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetchWithRetry(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Origin": "", // suppress tauri-plugin-http injected Origin header
        },
        // num_ctx must MATCH the chat turn's. Ollama keys its loaded runner on the option set, so a
        // second call with a different window unloads and reloads the model — on a CPU-only box that
        // is tens of seconds, twice per turn, for the post-turn knowledge reflection alone.
        // num_predict, when given, is what bounds the work: an aborted request may leave Ollama
        // generating with no client attached (see ollamaOptions).
        body: JSON.stringify({
          model: config.model,
          messages,
          stream: false,
          keep_alive: OLLAMA_KEEP_ALIVE,
          ...OLLAMA_THINK_OFF,
          ...(config.contextTokens || numPredict
            ? {
              options: {
                ...(config.contextTokens ? { num_ctx: Math.floor(config.contextTokens) } : {}),
                ...(numPredict ? { num_predict: Math.min(numPredict, ollamaMaxPredict(config)) } : {}),
              },
            }
            : {}),
        }),
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      log.error("callLLM", "Ollama unreachable", e);
      throw new Error(ollamaUnreachable(baseUrl, e));
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      if (response.status === 404) {
        throw new Error(`Ollama model "${config.model}" not found — run: ollama pull ${config.model}`);
      }
      throw new Error(`Ollama error ${response.status}: ${text || "unknown"}`);
    }
    const json = await response.json();
    const content = json.message?.content ?? "";
    log.info("callLLM", `Ollama response: ${content.length} chars`);
    return content;
  }

  if (config.provider === "openai" && config.openaiPlan) {
    const { token, req } = await planRun({ model: config.model, messages }, signal);
    return collectText(req, token, planFetch, signal);
  }

  if (config.provider === "openai") {
    if (!config.apiKey) throw new Error("OpenAI API key not set — go to Settings to add your key.");
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetchWithRetry("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${config.apiKey}`,
          "Origin": "",
        },
        body: JSON.stringify({ model: config.model, messages, ...openAIRequestFields(config.model) }),
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new Error(`Network error connecting to OpenAI: ${networkAwareMessage(e)}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      log.error("callLLM", "OpenAI error", { status: response.status, body: text });
      throw friendlyHttpError("OpenAI", response.status, text);
    }
    const json = await response.json();
    const content = json.choices?.[0]?.message?.content ?? "";
    log.info("callLLM", `OpenAI response: ${content.length} chars`);
    return content;
  }

  if (config.provider === "anthropic") {
    if (!config.apiKey) throw new Error("Anthropic API key not set — go to Settings to add your key.");
    const systemMsg = messages.find((m) => m.role === "system");
    const chatMsgs = messages.filter((m) => m.role !== "system");
    const body: Record<string, unknown> = {
      model: config.model,
      max_tokens: 8096,
      messages: chatMsgs,
      ...anthropicRequestFields(config.model),
    };
    if (systemMsg) body.system = systemMsg.content;

    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetchWithRetry("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.apiKey,
          "anthropic-version": "2023-06-01",
          "Origin": "",
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new Error(`Network error connecting to Anthropic: ${networkAwareMessage(e)}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      log.error("callLLM", "Anthropic error", { status: response.status, body: text });
      throw friendlyHttpError("Anthropic", response.status, text);
    }
    const json = await response.json();
    const content = json.content?.[0]?.text ?? "";
    log.info("callLLM", `Anthropic response: ${content.length} chars`);
    return content;
  }

  throw new Error(`Unknown provider "${config.provider}" — check Settings.`);
}

// ─── Ollama version probe (cached per baseUrl) ────────────────────────────────
// Only an answer is cached. A failed probe (Ollama not started yet, or stopped for a moment) is asked
// again next call: cached, it would send every structured call after Ollama came back with the loose
// "json" format instead of the schema, until the app restarted.
const ollamaVersionCache = new Map<string, string | null>();

export async function getOllamaVersion(ollamaUrl: string): Promise<string | null> {
  const base = normalizeBase(ollamaUrl || "http://127.0.0.1:11434");
  if (ollamaVersionCache.has(base)) return ollamaVersionCache.get(base)!;
  try {
    const response = await fetch(`${base}/api/version`, {
      method: "GET",
      headers: { "Accept": "application/json", "Origin": "" },
    });
    if (!response.ok) return null;
    const json = await response.json();
    const version = (typeof json.version === "string" ? json.version : null);
    ollamaVersionCache.set(base, version);
    log.info("getOllamaVersion", `Ollama ${base} → ${version ?? "unknown"}`);
    return version;
  } catch (e) {
    log.warn("getOllamaVersion", "probe failed", e);
    return null;
  }
}

// ─── Ollama loaded-model probe (/api/ps), not cached: the answer changes as Ollama loads and unloads ──
// True when Ollama has `config.model` in memory, at `config.contextTokens` when /api/ps reports a
// context length (a runner at another num_ctx reloads). Every app call sends the same num_ctx for a
// model (store.ts getOllamaNumCtx), so this is an exact size check; a config without contextTokens
// (an eval, a test) matches any size. False when it does not. null when the probe fails or the reply
// is unreadable. Rethrows only when `signal` aborted it.
export async function ollamaModelLoaded(config: LLMConfig, signal?: AbortSignal): Promise<boolean | null> {
  const base = normalizeBase(config.ollamaUrl || "http://127.0.0.1:11434");
  const want = config.model.includes(":") ? config.model : `${config.model}:latest`;
  try {
    const response = await fetch(`${base}/api/ps`, {
      method: "GET",
      headers: { "Accept": "application/json", "Origin": "" },
      signal,
    });
    if (!response.ok) return null;
    const json = await response.json();
    if (!Array.isArray(json?.models)) return null;
    const ctx = config.contextTokens ? Math.floor(config.contextTokens) : null;
    return json.models.some((m: { name?: unknown; model?: unknown; context_length?: unknown }) =>
      (m?.name === want || m?.model === want) &&
      (ctx === null || typeof m.context_length !== "number" || m.context_length === ctx));
  } catch (e) {
    if (signal?.aborted) throw e;
    log.warn("ollamaModelLoaded", "probe failed", e);
    return null;
  }
}

// ─── Ollama cold start: load the model before the first timed call ────────────
// Measured on a Ryzen 7 5800H, 8 GB, no GPU, offline, gemma4:e2b (4.6 GB): the first request after
// Ollama started took 125 s, 88 s of it loading the weights; warm, a short answer took 0.1 s. Every
// timed call paid that load inside its own budget: the check before a course build gave up at 90 s,
// a chat turn's first byte and quiz grading's per-call timeout counted it too. Now the load runs
// first with its own budget, and a model already in memory (/api/ps) costs one local GET.

/** How long Ollama keeps the model in memory after the last request. Ollama's own default is 5
 *  minutes, shorter than a learner reading a lesson or working a problem on paper, and on a CPU-only
 *  machine the reload after that pause is the cold start again. 30 minutes covers a lesson-length
 *  pause. Not -1 (forever): the 4–5 GB would stay held after the learner walks away, on machines
 *  that have 8 GB in all. It changes how long the model stays in memory, not how much it takes. */
export const OLLAMA_KEEP_ALIVE = "30m";

/** The load's own budget, apart from any call's. Measured 88 s; this leaves room for a slower disk. */
export const OLLAMA_LOAD_TIMEOUT_MS = 5 * 60_000;

/** Bounds the /api/ps probe, so an Ollama that accepts the connection and never answers costs this,
 *  not a hang. The probe is a local GET that answers in milliseconds when Ollama is healthy. */
export const OLLAMA_PS_PROBE_TIMEOUT_MS = 3_000;

// One load per (server, model, num_ctx) at a time: a second caller waits on the first one's load.
const ollamaLoads = new Map<string, Promise<void>>();
// Every Ollama model this session asked for, so closing the app can unload them (unloadOllamaModels).
const ollamaModelsUsed = new Map<string, { base: string; model: string }>();
const ollamaLoading = new Set<string>();
let ollamaLoadWaiters = 0;
const warmupListeners = new Set<(waiting: boolean) => void>();

/** True while someone is waiting on a model load. A load started in the background with nobody
 *  waiting on it is not shown: the point of starting it early is that nobody sees it. */
export function isWaitingForTutorLoad(): boolean {
  return ollamaLoadWaiters > 0 && ollamaLoading.size > 0;
}

/** Called with isWaitingForTutorLoad() whenever it may have changed. Returns the unsubscribe. */
export function onTutorLoadWait(listener: (waiting: boolean) => void): () => void {
  warmupListeners.add(listener);
  return () => { warmupListeners.delete(listener); };
}

function notifyTutorLoadWait() {
  const waiting = isWaitingForTutorLoad();
  for (const l of warmupListeners) l(waiting);
}

// /api/ps, bounded by OLLAMA_PS_PROBE_TIMEOUT_MS and the caller's signal. null when it can't tell.
async function probeOllamaLoaded(config: LLMConfig, signal?: AbortSignal): Promise<boolean | null> {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (signal?.aborted) ctrl.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), OLLAMA_PS_PROBE_TIMEOUT_MS);
  try {
    return await ollamaModelLoaded(config, ctrl.signal);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// Ollama loads a model on a /api/generate request with no prompt, and answers done_reason "load".
// num_ctx must match the calls that follow: Ollama keys a loaded model on it, so a load at another
// window would be thrown away by the first real call. Only a load that runs out of time throws. An
// unreachable Ollama or an HTTP error is left to the call itself, which already says it plainly.
async function loadOllamaModel(config: LLMConfig, key: string): Promise<void> {
  const base = normalizeBase(config.ollamaUrl || "http://127.0.0.1:11434");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), OLLAMA_LOAD_TIMEOUT_MS);
  const started = Date.now();
  ollamaLoading.add(key);
  notifyTutorLoadWait();
  log.info("loadOllamaModel", `POST ${base}/api/generate (load) model=${config.model}`);
  try {
    const response = await fetch(`${base}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json", "Origin": "" },
      body: JSON.stringify({
        model: config.model,
        stream: false,
        keep_alive: OLLAMA_KEEP_ALIVE,
        ...(config.contextTokens ? { options: { num_ctx: Math.floor(config.contextTokens) } } : {}),
      }),
      signal: ctrl.signal,
    });
    const text = await response.text().catch(() => "");
    if (response.ok) log.info("loadOllamaModel", `${config.model} loaded in ${Date.now() - started} ms`);
    else log.warn("loadOllamaModel", `load answered ${response.status}: ${text.slice(0, 200)}`);
  } catch (e) {
    if (ctrl.signal.aborted) {
      throw new Error(`Ollama did not finish loading "${config.model}" within ${OLLAMA_LOAD_TIMEOUT_MS / 1000}s.`);
    }
    log.warn("loadOllamaModel", "load request failed; the call itself will report it", e);
  } finally {
    clearTimeout(timer);
    ollamaLoading.delete(key);
    notifyTutorLoadWait();
  }
}

// Resolves with `p`, or rejects with "Aborted" as soon as `signal` fires. The load itself goes on.
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new Error("Aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Make sure Ollama has `config.model` in memory, at `config.contextTokens`, before a timed call.
 * A no-op for a cloud provider, for a model already loaded, and when /api/ps can't tell. Waiting
 * stops with "Aborted" when `signal` fires; the load goes on, so the next call finds it done.
 * `background` starts the load and returns without waiting: the app does this at start.
 * Throws only when the load runs past OLLAMA_LOAD_TIMEOUT_MS.
 */
export async function warmOllamaModel(
  config: LLMConfig,
  opts: { signal?: AbortSignal; background?: boolean } = {},
): Promise<void> {
  if (config.provider !== "ollama") return;
  const base = normalizeBase(config.ollamaUrl || "http://127.0.0.1:11434");
  ollamaModelsUsed.set(`${base}|${config.model}`, { base, model: config.model });
  const key = `${base}|${config.model}|${config.contextTokens ? Math.floor(config.contextTokens) : ""}`;
  let load = ollamaLoads.get(key);
  if (!load) {
    const loaded = await probeOllamaLoaded(config, opts.signal);
    if (opts.signal?.aborted) throw new Error("Aborted");
    if (loaded !== false) return;
    load = ollamaLoads.get(key); // another caller may have started it while this one probed
    if (!load) {
      const started = loadOllamaModel(config, key).finally(() => { ollamaLoads.delete(key); });
      started.catch(() => {}); // a waiter that gave up must not leave the timeout unhandled
      ollamaLoads.set(key, started);
      load = started;
    }
  }
  if (opts.background) return;
  ollamaLoadWaiters++;
  notifyTutorLoadWait();
  try {
    await untilAborted(load, opts.signal);
  } finally {
    ollamaLoadWaiters--;
    notifyTutorLoadWait();
  }
}

/** How long closing the app waits for Ollama to unload. The window closes either way. */
export const OLLAMA_UNLOAD_TIMEOUT_MS = 2_000;

/**
 * Ask Ollama to unload every model this session used (keep_alive 0), so the 4–5 GB is not held for
 * the rest of OLLAMA_KEEP_ALIVE after the family closes the app. Called when the window closes.
 * Never throws; a model another program also uses is loaded again on its next request.
 */
export async function unloadOllamaModels(): Promise<void> {
  const used = [...ollamaModelsUsed.values()];
  ollamaModelsUsed.clear();
  await Promise.all(used.map(async ({ base, model }) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), OLLAMA_UNLOAD_TIMEOUT_MS);
    try {
      await fetch(`${base}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json", "Origin": "" },
        body: JSON.stringify({ model, keep_alive: 0 }),
        signal: ctrl.signal,
      });
    } catch (e) {
      log.warn("unloadOllamaModels", `could not unload ${model}`, e);
    } finally {
      clearTimeout(timer);
    }
  }));
}

function ollamaSupportsSchemaFormat(version: string | null): boolean {
  // Schema-as-format introduced in Ollama 0.5.0
  if (!version) return false;
  const parts = version.split(".").map((p) => parseInt(p, 10));
  if (Number.isNaN(parts[0])) return false;
  if (parts[0] > 0) return true;
  if (parts[0] === 0 && (parts[1] ?? 0) >= 5) return true;
  return false;
}

// ─── Model tier detection ─────────────────────────────────────────────────────
// The harness adapts to the chosen model's capability tier — tiny/small models
// get shorter prompts, looser schemas, sequential calls, longer timeouts. Tier is
// auto-detected (Ollama via /api/show parameter_size; cloud via a static map).
// Users never pick a tier directly.

// Per-session cache; keyed by "provider:model". Cleared on app restart.
const profileCache = new Map<string, ModelProfile>();

// What the harness knows about the chosen model. `tier` answers "how smart is it" and drives schema
// relaxation / few-shot / timeouts. The other two answer questions tier CANNOT: a 4B model with a 32k
// window and a 4B model with a 2k window share a tier and need opposite behavior. Both new fields come
// out of the SAME /api/show response detectModelTier already fetched and threw away.
export interface ModelProfile {
  tier: ModelTier;
  // The model's own maximum context, in tokens. The app sends min(this, user setting) as num_ctx —
  // before this existed, nothing sent num_ctx at all and every turn silently ran at Ollama's default.
  contextTokens: number;
  // Whether the model's template declares native tool support. `false` makes selectTools offer no
  // tools (#127), so the turn runs as grounded chat. A text-level tool-call parser is still Phase 3.
  supportsTools: boolean;
}

// Conservative floor when a probe fails or reports nothing. Matches Ollama's own default, so an
// unknown model behaves exactly as it did before this module existed.
const FALLBACK_CONTEXT_TOKENS = 4096;

// Cloud models all have large windows and native tool support; we don't probe them.
const CLOUD_CONTEXT_TOKENS = 128_000;

// Tier budgets — knobs the rest of the harness reads to adapt behavior.
//   minLengthScale   — schema minLength/minItems constraints multiplied by this before send/validate
//   perCallTimeoutMs — abort a single NON-STREAMING call after this long. Generous because the
//                      harness runs many calls; one slow one stalling for ~3min is better UX than a
//                      fast abort that breaks the whole pipeline. Streaming calls do NOT use this —
//                      they use a stall timer (see `withStallSignal`), because a wall-clock budget on
//                      a stream kills generations that are working fine, just slowly.
//
// Three former fields — `promptCharCap`, `expansionParallelism`, `fewShot` — were removed in #86.
// Every one of them appeared only in this declaration: nothing ever read them. `fewShot` in
// particular is a live BEHAVIOR, but curriculum.ts derives it by hand from the tier (`curriculum.ts:586`
// and `:861`) and never consulted this table. Keep it that way — a knob nobody turns is worse than no
// knob, because it reads as configuration and is actually decoration.
export const TIER_BUDGETS: Record<ModelTier, {
  minLengthScale: number;
  perCallTimeoutMs: number;
}> = {
  tiny:   { minLengthScale: 0.5, perCallTimeoutMs: 180_000 },
  small:  { minLengthScale: 0.5, perCallTimeoutMs: 150_000 },
  medium: { minLengthScale: 1.0, perCallTimeoutMs: 120_000 },
  large:  { minLengthScale: 1.0, perCallTimeoutMs: 90_000  },
};

// Cloud APIs (OpenAI/Anthropic) are reliable and fast — tighten their effective timeout
// to half the tier value. This keeps the safety net for stuck local models while
// catching real cloud-side hangs quickly. The exception is GPT-6 other than Luna: those models
// cannot turn reasoning off, and callLLMStructured does not retry a timeout, so they keep the
// full tier budget (90s for "large") rather than 45s.
export function effectivePerCallTimeoutMs(provider: string, tier: ModelTier | undefined, model = ""): number {
  const base = tier ? TIER_BUDGETS[tier].perCallTimeoutMs : 120_000;
  if (provider === "openai" && isGpt6(model) && !isGpt6Luna(model)) return base;
  if (provider === "openai" || provider === "anthropic") return Math.round(base / 2);
  return base;
}

// GPT-6 family predicates, shared by cloudModelTier, openAIRequestFields and the timeout above, so the
// three can never disagree on which id is Luna.
function isGpt6(model: string): boolean {
  return model.toLowerCase().startsWith("gpt-6");
}
function isGpt6Luna(model: string): boolean {
  return isGpt6(model) && model.toLowerCase().includes("luna");
}

// Static cloud-model tier map. Substring match — covers versioned variants like
// "claude-sonnet-4-6-20250101" without needing an entry per snapshot.
export function cloudModelTier(provider: "openai" | "anthropic", model: string): ModelTier {
  const m = model.toLowerCase();
  if (provider === "openai") {
    if (isGpt6(m)) return isGpt6Luna(m) ? "medium" : "large"; // Luna is the cheap one
    if (m.includes("gpt-4") && !m.includes("mini") && !m.includes("nano")) return "large";
    if (m.includes("gpt-5")) return "large";
    if (m.includes("o3") || m.includes("o4")) return "large";
    if (m.includes("mini") || m.includes("nano")) return "medium";
    return "medium";
  }
  // anthropic
  if (m.includes("opus") || m.includes("fable")) return "large";
  if (m.includes("sonnet")) return "large";
  if (m.includes("haiku")) return "medium";
  return "medium";
}

// Per-model request fields for OpenAI Chat Completions. GPT-6 models reason by default
// (https://developers.openai.com/api/docs/guides/latest-model). Luna takes reasoning_effort "none",
// which is the only way it calls tools on Chat Completions
// (https://developers.openai.com/api/docs/models/gpt-6-luna). No GPT-6 model gets a temperature: the
// docs only imply Luna accepts one at "none", and a wrong guess would 400 every structured call.
// Sol and Astra cannot go to "none". Older models are unchanged.
export function openAIRequestFields(model: string, temperature?: number): Record<string, unknown> {
  if (isGpt6Luna(model)) return { reasoning_effort: "none" };
  if (isGpt6(model)) return {};
  return temperature === undefined ? {} : { temperature };
}

// Per-model request fields for the Anthropic Messages API (anthropic-version 2023-06-01). Claude 4.7
// and later answer a non-default temperature with a 400
// (https://platform.claude.com/docs/en/about-claude/model-deprecations). Haiku 5.5 thinks by default;
// OpenEdu reads only text blocks and does not send thinking blocks back on tool turns, so thinking is
// switched off, which Haiku 5.5 accepts (https://platform.claude.com/docs/en/models/haiku-5-5/overview).
export function anthropicRequestFields(model: string, temperature?: number): Record<string, unknown> {
  const m = model.toLowerCase();
  const fields: Record<string, unknown> = {};
  if (temperature !== undefined && !claudeAtLeast47(m)) fields.temperature = temperature;
  if (m.startsWith("claude-haiku-5-5")) fields.thinking = { type: "disabled" };
  return fields;
}

// True for Claude 4.7 and later, by the version in the id: "claude-opus-4-10" is 4.10, "claude-sonnet-5" is
// 5.0. The minor is one or two digits, so a dated id such as "claude-opus-4-20250514" reads as 4.0.
// Old-style ids ("claude-3-7-sonnet-...") do not match and count as earlier.
function claudeAtLeast47(model: string): boolean {
  const v = /^claude-[a-z]+-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model);
  if (!v) return false;
  const major = Number(v[1]), minor = Number(v[2] ?? 0);
  return major > 4 || (major === 4 && minor >= 7);
}

// Parse Ollama's parameter_size string like "3.8B", "7B", "1.5B", "70B".
// Returns number of parameters in billions, or null on parse failure.
function parseParamBillions(s: string | undefined | null): number | null {
  if (!s) return null;
  const match = /^([\d.]+)\s*([BMK])$/i.exec(s.trim());
  if (!match) return null;
  const n = parseFloat(match[1]);
  if (!Number.isFinite(n)) return null;
  const unit = match[2].toUpperCase();
  if (unit === "B") return n;
  if (unit === "M") return n / 1000;
  if (unit === "K") return n / 1_000_000;
  return null;
}

function tierFromBillions(b: number | null): ModelTier {
  if (b === null) return "small"; // safe default for unknown Ollama models
  if (b < 3) return "tiny";
  if (b < 6) return "small";
  if (b < 20) return "medium";
  return "large";
}

// Name-based tier override for Ollama models where the actual parameter count
// doesn't reflect effective/active params at inference (e.g., Gemma 3n's
// Matformer architecture: "e4b" has 4B *effective* params but Ollama's
// /api/show reports the ~7-8B total). Without this, gemma3n:e4b mis-tiers as
// "medium" (with a tight timeout) when it behaves like a 4B model at runtime.
// Returns null when no override applies — caller falls back to parameter_size mapping.
function ollamaNameTierOverride(model: string): ModelTier | null {
  // Match e2b / e4b suffixes used by Gemma 3n / gemma4 aliases.
  const m = model.toLowerCase();
  if (/(?:^|[-:_])e2b(?:[-:_]|$)/.test(m)) return "tiny";
  if (/(?:^|[-:_])e4b(?:[-:_]|$)/.test(m)) return "small";
  return null;
}

// Pull the context length out of an /api/show response. Ollama nests it under `model_info` keyed by
// the architecture, e.g. `gemma3.context_length` / `llama.context_length` / `qwen2.context_length`.
// We read `general.architecture` to build the key, then fall back to scanning for any `*.context_length`
// so a model family we've never seen still reports correctly — the alternative is another hardcoded
// name table, and this file already has one of those too many.
export function parseContextLength(modelInfo: unknown): number | null {
  if (!modelInfo || typeof modelInfo !== "object") return null;
  const info = modelInfo as Record<string, unknown>;
  const arch = typeof info["general.architecture"] === "string" ? (info["general.architecture"] as string) : null;
  const candidates = arch ? [`${arch}.context_length`] : [];
  for (const key of Object.keys(info)) if (key.endsWith(".context_length")) candidates.push(key);
  for (const key of candidates) {
    const v = info[key];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.floor(v);
  }
  return null;
}

// Ollama reports native tool support in a `capabilities` array (e.g. ["completion","tools"]).
// Absent on older Ollama builds — and "we don't know" must NOT read as "no tools", or every turn on
// an older server would silently lose its tools. Unknown therefore means `true`: preserve the
// pre-existing behavior and only act on positive evidence of absence.
function parseSupportsTools(capabilities: unknown): boolean {
  if (!Array.isArray(capabilities)) return true;
  return capabilities.some((c) => typeof c === "string" && c.toLowerCase() === "tools");
}

// The full probe. One /api/show round-trip per model per session, cached.
//
// Note the shape change from the old tier-only version: a name override (the Matformer e2b/e4b
// correction) used to SHORT-CIRCUIT the network call entirely, which meant the floor model — the one
// this whole app is tuned for — was the one model we never learned the context window of. Now the
// probe always runs for Ollama and the override only decides `tier`.
export async function detectModelProfile(config: LLMConfig): Promise<ModelProfile> {
  const cacheKey = `${config.provider}:${config.model}`;
  const hit = profileCache.get(cacheKey);
  if (hit) return hit;

  let profile: ModelProfile;
  if (config.provider === "openai" || config.provider === "anthropic") {
    profile = {
      tier: cloudModelTier(config.provider, config.model),
      contextTokens: CLOUD_CONTEXT_TOKENS,
      supportsTools: true,
    };
  } else {
    // Ollama. The name override wins on tier (for Matformer / "effective param" models whose
    // /api/show parameter count is misleading); everything else comes from the probe.
    const nameOverride = ollamaNameTierOverride(config.model);
    const baseUrl = normalizeBase(config.ollamaUrl || "http://127.0.0.1:11434");
    let tier: ModelTier = nameOverride ?? "small";
    let contextTokens = FALLBACK_CONTEXT_TOKENS;
    let supportsTools = true;
    let probed = false;

    try {
      const response = await fetch(`${baseUrl}/api/show`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json", "Origin": "" },
        body: JSON.stringify({ name: config.model }),
      });
      if (!response.ok) {
        log.warn("detectModelProfile", `Ollama /api/show ${response.status} for ${config.model} — using fallbacks`);
      } else {
        const json = await response.json();
        if (!nameOverride) {
          const sizeStr: string | undefined = json?.details?.parameter_size;
          tier = tierFromBillions(parseParamBillions(sizeStr));
        }
        contextTokens = parseContextLength(json?.model_info) ?? FALLBACK_CONTEXT_TOKENS;
        supportsTools = parseSupportsTools(json?.capabilities);
        probed = true;
      }
    } catch (e) {
      log.warn("detectModelProfile", "probe failed — using fallbacks", e);
    }

    profile = { tier, contextTokens, supportsTools };
    log.info(
      "detectModelProfile",
      `${config.model} → tier=${tier}${nameOverride ? " (name-override)" : ""} ctx=${contextTokens} tools=${supportsTools}${probed ? "" : " (probe failed — not cached)"}`,
    );
    // Do NOT cache a failed probe. Ollama is commonly not running yet on the first turn after
    // launch; caching the fallback would pin the whole session to a 4096 window and the wrong tier
    // even after the user starts it. Retrying costs one cheap local request.
    if (!probed) return profile;
  }

  profileCache.set(cacheKey, profile);
  return profile;
}

// Back-compat shim. All 11 existing tier call sites go through this unchanged — widening the probe
// was explicitly not an excuse to churn curriculum.ts.
export async function detectModelTier(config: LLMConfig): Promise<ModelTier> {
  return (await detectModelProfile(config)).tier;
}

// ─── Structured output: schema-enforced JSON with repair-retry ────────────────
// Goal: reliable JSON from small local models (gemma4:e4b) and from cloud APIs alike.
// Strategy: provider-native enforcement first (Ollama format-schema, OpenAI json_schema strict,
// Anthropic structured outputs, output_config.format), validate against schema in TS, repair-retry on failure.

export interface StructuredOpts<T = unknown> {
  schema: object;             // JSON Schema (subset: type/required/additionalProperties/properties/items/enum/pattern/min*/max*)
  toolName?: string;          // OpenAI json_schema name + Anthropic's forced-tool fallback name (default "Output")
  maxRepairAttempts?: number; // default 2
  temperature?: number;       // default 0.2 (low — schema mode plus low temp = stable output)
  signal?: AbortSignal;
  onProgress?: (msg: string) => void;
  // Caller-supplied semantic validation that runs after structural schema validation.
  // Use this for cross-field constraints schema can't express (uniqueness, completeness, etc.).
  // Return [] when valid; return human-readable issue strings to trigger repair-retry.
  validate?: (parsed: T) => string[];
  // When set to tiny/small, the schema's minLength constraints are halved before being
  // sent to the provider AND used for local validation. Small models often produce
  // technically-valid content that misses minLength by a character or two; this prevents
  // pointless repair-retry rejections without accepting genuinely empty fields.
  tier?: ModelTier;
  // Ollama only: tools to declare on the request, exactly as a chat turn declares them. Not for the
  // model to call (the schema constrains the output); sent so the rendered prompt's prefix matches a
  // chat turn's and Ollama's prefix cache survives the call (kernel/gloss.ts). Ignored by cloud
  // providers, whose structured paths use their own tool / response_format envelope.
  tools?: ProviderToolDef[];
  // Ollama only: cap on output tokens, below the default ollamaMaxPredict(config). For a call whose
  // answer is known to be short (kernel/gloss.ts), so a rambling model stops early.
  numPredict?: number;
  // Default true: a reply whose only fault is a string past its maxLength is shortened at a sentence or
  // word boundary (trimOverlongStrings) instead of failing. Set false where a shortened field could
  // change what it means, e.g. a quiz question whose asking sentence comes last, or a lesson section or
  // worked example whose last steps and answer would be cut (curriculum.ts generateLesson, raise-hand.ts).
  trimOverlong?: boolean;
}

// Deep-clone a JSON schema and scale every minLength / minItems found within by `scale`.
// Walks objects (properties), arrays (items), and is safe on the JSON-Schema subset we use.
// Returns a fresh schema — the input is not mutated.
function scaleSchemaMinima(schema: object, scale: number): object {
  if (scale === 1.0) return schema;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if ((k === "minLength" || k === "minItems") && typeof v === "number") {
          out[k] = Math.max(1, Math.floor(v * scale));
        } else {
          out[k] = walk(v);
        }
      }
      return out;
    }
    return node;
  };
  return walk(schema) as object;
}

// Schema validator — supports the subset of JSON Schema we actually use.
// Returns an array of human-readable issues; empty array means valid.
function validateAgainstSchema(value: unknown, schema: Record<string, unknown>, path = "$"): string[] {
  const issues: string[] = [];
  const s = schema as Record<string, unknown>;
  const t = s.type as string | undefined;

  if (t === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      issues.push(`${path}: expected object`);
      return issues;
    }
    const v = value as Record<string, unknown>;
    const required = (s.required as string[] | undefined) ?? [];
    for (const key of required) if (!(key in v)) issues.push(`${path}.${key}: missing required field`);
    const props = (s.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
    if (s.additionalProperties === false) {
      for (const key of Object.keys(v)) if (!(key in props)) issues.push(`${path}.${key}: not allowed by schema`);
    }
    for (const key of Object.keys(props)) {
      if (key in v) issues.push(...validateAgainstSchema(v[key], props[key], `${path}.${key}`));
    }
    return issues;
  }

  if (t === "array") {
    if (!Array.isArray(value)) { issues.push(`${path}: expected array`); return issues; }
    const min = s.minItems as number | undefined;
    const max = s.maxItems as number | undefined;
    if (min !== undefined && value.length < min) issues.push(`${path}: expected ≥${min} items, got ${value.length}`);
    if (max !== undefined && value.length > max) issues.push(`${path}: expected ≤${max} items, got ${value.length}`);
    const items = s.items as Record<string, unknown> | undefined;
    if (items) {
      for (let i = 0; i < value.length; i++) issues.push(...validateAgainstSchema(value[i], items, `${path}[${i}]`));
    }
    return issues;
  }

  if (t === "string") {
    if (typeof value !== "string") { issues.push(`${path}: expected string`); return issues; }
    const min = s.minLength as number | undefined;
    const max = s.maxLength as number | undefined;
    if (min !== undefined && value.length < min) issues.push(`${path}: string too short (${value.length} < ${min})`);
    if (max !== undefined && value.length > max) issues.push(`${path}: string too long (${value.length} > ${max})`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern).test(value)) issues.push(`${path}: does not match pattern ${s.pattern}`);
    if (Array.isArray(s.enum) && !s.enum.includes(value)) issues.push(`${path}: "${value}" not in enum`);
    return issues;
  }

  if (t === "number" || t === "integer") {
    if (typeof value !== "number" || Number.isNaN(value)) { issues.push(`${path}: expected number`); return issues; }
    if (t === "integer" && !Number.isInteger(value)) issues.push(`${path}: expected integer`);
    const min = s.minimum as number | undefined;
    const max = s.maximum as number | undefined;
    if (min !== undefined && value < min) issues.push(`${path}: ${value} < minimum ${min}`);
    if (max !== undefined && value > max) issues.push(`${path}: ${value} > maximum ${max}`);
    if (Array.isArray(s.enum) && !s.enum.includes(value)) issues.push(`${path}: ${value} not in enum`);
    return issues;
  }

  if (t === "boolean") {
    if (typeof value !== "boolean") issues.push(`${path}: expected boolean`);
    return issues;
  }

  return issues;
}

// ─── Over-long strings: trimmed by code, not failed ───────────────────────────
// Ollama and Anthropic do not enforce maxLength while the model writes. Ollama's format grammar omits it;
// Anthropic's structured outputs reject it, so it reaches the model only as words in the description
// (anthropicOutputSchema), and the forced tool_use used before took it in input_schema but did not
// constrain to it (probe, 2026-11-14: claude-haiku-5-5 wrote 156-195 characters into a 120-character
// field, 3 of 3). B10 lost
// 19 of 20 Haiku course builds to this, every one 1-20% over a cap (what_it_is 407-447 of 400,
// level_description 412-479 of 400, domains[].focus 201-228 of 200, objective 242-253 of 240), and the
// two repairs never got under it. So when length is the only thing wrong, code shortens the field.

const SENTENCE_END = /[.!?…]["'”’)\]]*(?=\s|$)/g;
const ABBREVIATION = /(?:^|[\s(])(?:[A-Za-z]\.){1,3}$|(?:^|[\s(])(?:Mr|Mrs|Ms|Dr|St|vs|No|approx|e\.g|i\.e)\.$/i;
const TOO_LONG = /: string too long \(\d+ > \d+\)$/;
// "3." at the start of a line is a numbered list's marker, not the end of a sentence.
const LIST_MARKER = /(?:^|\n)[ \t]*\d+\.$/;

/**
 * `text` shortened to at most `max` characters: up to the last sentence end that fits, or, when no
 * complete sentence of at least `min` characters fits, up to the last whole word plus "…". Never cuts
 * inside a word. null when neither fits (one word longer than `max`, or what is left is under `min`).
 */
export function trimToLimit(text: string, max: number, min = 0): string | null {
  if (text.length <= max) return text;
  const floor = Math.max(1, min);
  const head = text.slice(0, max);
  let sentence = "";
  for (const m of head.matchAll(SENTENCE_END)) {
    const end = m.index! + m[0].length;
    const before = head.slice(0, m.index! + 1);
    if (ABBREVIATION.test(before) || LIST_MARKER.test(before)) continue;
    sentence = text.slice(0, end).trimEnd();
  }
  if (sentence.length >= floor) return sentence;
  // Room for the ellipsis: the cut is at a space at or before index max - 1.
  const space = text.slice(0, max).search(/\s\S*$/);
  if (space <= 0) return null;
  const words = text.slice(0, space).replace(/[\s,;:(\-–—]+$/, "");
  const cut = `${words}…`;
  return words.length > 0 && cut.length <= max && cut.length >= floor ? cut : null;
}

/**
 * `value` with every string longer than its schema's maxLength shortened by trimToLimit, and the
 * paths changed. null when some over-long string cannot be shortened that way.
 */
export function trimOverlongStrings(
  value: unknown, schema: Record<string, unknown>, path = "$",
): { value: unknown; trimmed: Array<{ path: string; from: number; to: number }> } | null {
  const trimmed: Array<{ path: string; from: number; to: number }> = [];
  const walk = (v: unknown, s: Record<string, unknown>, p: string): unknown => {
    if (s.type === "object" && v !== null && typeof v === "object" && !Array.isArray(v)) {
      const props = (s.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
      const out: Record<string, unknown> = { ...(v as Record<string, unknown>) };
      for (const k of Object.keys(props)) if (k in out) out[k] = walk(out[k], props[k], `${p}.${k}`);
      return out;
    }
    if (s.type === "array" && Array.isArray(v) && s.items) {
      return v.map((x, i) => walk(x, s.items as Record<string, unknown>, `${p}[${i}]`));
    }
    if (s.type === "string" && typeof v === "string" && typeof s.maxLength === "number" && v.length > s.maxLength) {
      const t = trimToLimit(v, s.maxLength, typeof s.minLength === "number" ? s.minLength : 0);
      if (t === null) throw new Error(p);
      trimmed.push({ path: p, from: v.length, to: t.length });
      return t;
    }
    return v;
  };
  try {
    return { value: walk(value, schema, path), trimmed };
  } catch {
    return null;
  }
}

interface ProviderResult { raw: string; parsed: unknown }

async function callOllamaStructured(
  messages: Array<{ role: string; content: string }>,
  config: LLMConfig,
  schema: object,
  temperature: number,
  signal?: AbortSignal,
  tools?: ProviderToolDef[],
  numPredict?: number,
): Promise<ProviderResult> {
  const baseUrl = normalizeBase(config.ollamaUrl || "http://127.0.0.1:11434");
  const version = await getOllamaVersion(baseUrl);
  const supportsSchema = ollamaSupportsSchemaFormat(version);

  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    stream: false,
    // num_ctx: the same window chat sends (store.ts getOllamaNumCtx), so course building and quiz
    // grading reuse the runner chat loaded instead of reloading the model at Ollama's default.
    // num_predict is bounded for the same reason as chat turns (see ollamaOptions): a timed-out call
    // aborts the fetch, but Ollama keeps generating with no client attached.
    options: {
      temperature,
      num_predict: numPredict ? Math.min(numPredict, ollamaMaxPredict(config)) : ollamaMaxPredict(config),
      ...(config.contextTokens ? { num_ctx: Math.floor(config.contextTokens) } : {}),
    },
    format: supportsSchema ? schema : "json",
    keep_alive: OLLAMA_KEEP_ALIVE,
    ...OLLAMA_THINK_OFF,
  };
  const toolDefs = ollamaToolDefs(tools);
  if (toolDefs) body.tools = toolDefs;

  log.info("callOllamaStructured", `POST ${baseUrl}/api/chat schema=${supportsSchema ? "yes" : "json-loose"} v=${version ?? "?"}`);

  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json", "Origin": "" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    log.error("callOllamaStructured", "Ollama unreachable", e);
    throw new Error(ollamaUnreachable(baseUrl, e));
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    if (response.status === 404) throw new Error(`Ollama model "${config.model}" not found — run: ollama pull ${config.model}`);
    throw new Error(`Ollama error ${response.status}: ${text || "unknown"}`);
  }

  const json = await response.json();
  const raw: string = json.message?.content ?? "";

  // A truncated structured call is not a malformed one, and conflating them is what made a working
  // model look broken. Name the two cases so the caller's error text points at the cause.
  if (!raw.trim()) {
    const thinking: string = json.message?.thinking ?? "";
    if (json.done_reason === "length") {
      throw new Error(
        thinking
          ? `Ollama model "${config.model}" spent its whole context window reasoning and returned no answer ` +
            `(done_reason=length, ${thinking.length} chars of thinking). Raise the context window, or the model is ` +
            `ignoring think:false.`
          : `Ollama model "${config.model}" hit its context limit before emitting an answer (done_reason=length). ` +
            `Raise the context window in Settings.`,
      );
    }
    if (thinking) {
      throw new Error(
        `Ollama model "${config.model}" returned reasoning but no answer. It may not honour think:false — ` +
          `try a different model for structured output.`,
      );
    }
  }

  let parsed: unknown = null;
  try { parsed = tryParseJsonLenient(raw); }
  catch {
    // Last-ditch brace extraction in case model wrapped output in prose
    const first = raw.indexOf("{"), last = raw.lastIndexOf("}");
    if (first !== -1 && last > first) {
      try { parsed = tryParseJsonLenient(raw.slice(first, last + 1)); } catch { parsed = null; }
    }
  }
  return { raw, parsed };
}

async function callOpenAIStructured(
  messages: Array<{ role: string; content: string }>,
  config: LLMConfig,
  schema: object,
  toolName: string,
  temperature: number,
  signal?: AbortSignal,
): Promise<ProviderResult> {
  if (config.openaiPlan) {
    // The plan takes the same strict JSON schema, through the Responses API's text.format.
    const raw = await collectText({ model: config.model, messages, schema: { name: toolName, schema } }, await planToken(), planFetch, signal);
    let parsed: unknown = null;
    try { parsed = tryParseJsonLenient(raw); } catch { parsed = null; }
    return { raw, parsed };
  }
  if (!config.apiKey) throw new Error("OpenAI API key not set — go to Settings to add your key.");

  const body = {
    model: config.model,
    messages,
    ...openAIRequestFields(config.model, temperature),
    response_format: {
      type: "json_schema",
      json_schema: { name: toolName, strict: true, schema },
    },
  };

  log.info("callOpenAIStructured", `model=${config.model} toolName=${toolName}`);

  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetchWithRetry("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${config.apiKey}`,
        "Origin": "",
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") throw e;
    throw new Error(`Network error connecting to OpenAI: ${networkAwareMessage(e)}`);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw friendlyHttpError("OpenAI", response.status, text);
  }

  const json = await response.json();
  const raw: string = json.choices?.[0]?.message?.content ?? "";
  let parsed: unknown = null;
  try { parsed = tryParseJsonLenient(raw); } catch { parsed = null; }
  return { raw, parsed };
}

// ─── Anthropic structured outputs ─────────────────────────────────────────────
// Anthropic structured calls ask for structured outputs (`output_config.format`, a JSON schema the reply
// is constrained to). They used to force a tool (`tool_choice`), which Claude Sonnet 5.5, Opus 5.5 and
// Fable 5.2 answer with a 400; all four current models accept output_config.format (TerraTutor B10
// round 2's probe, 2026-11-14). The API rejects some JSON Schema keywords there
// (https://platform.claude.com/docs/en/build-with-claude/structured-outputs, "JSON Schema limitations"):
// string lengths, numeric bounds, array bounds other than minItems 0 or 1, and any object without
// additionalProperties false. anthropicOutputSchema sends a copy without them, with each dropped bound
// written into the field's description so the model still sees it; callLLMStructured validates the reply
// against the full schema, so a too-short array or an over-long string still goes to the trim or the
// repair prompt as before.

const ANTHROPIC_DROPPED_KEYWORDS = new Set([
  "minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "minItems", "maxItems", "uniqueItems", "minProperties", "maxProperties", "$schema",
]);
const ANTHROPIC_FORMATS = new Set(["date-time", "time", "date", "duration", "email", "hostname", "uri", "ipv4", "ipv6", "uuid"]);
// Keys whose value is data, not a schema: copied as they are.
const SCHEMA_DATA_KEYS = new Set(["enum", "const", "default", "required", "examples"]);
// Keys whose value maps names to schemas: the names are not keywords.
const SCHEMA_MAP_KEYS = new Set(["properties", "$defs", "definitions"]);

function droppedBoundText(key: string, value: unknown): string | null {
  if (typeof value !== "number") return null;
  switch (key) {
    case "minLength": return `at least ${value} characters`;
    case "maxLength": return `at most ${value} characters`;
    case "minItems": return `at least ${value} items`;
    case "maxItems": return `at most ${value} items`;
    case "minimum": return `at least ${value}`;
    case "maximum": return `at most ${value}`;
    case "exclusiveMinimum": return `more than ${value}`;
    case "exclusiveMaximum": return `less than ${value}`;
    default: return null;
  }
}

/** `schema` as Anthropic's structured outputs accept it (see above). A fresh copy; the input is not changed. */
export function anthropicOutputSchema(schema: object): object {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node === null || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    const bounds: string[] = [];
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (SCHEMA_DATA_KEYS.has(k)) { out[k] = v; continue; }
      if (SCHEMA_MAP_KEYS.has(k) && v !== null && typeof v === "object" && !Array.isArray(v)) {
        out[k] = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([name, s]) => [name, walk(s)]));
        continue;
      }
      if (k === "minItems" && (v === 0 || v === 1)) { out[k] = v; continue; }
      if (ANTHROPIC_DROPPED_KEYWORDS.has(k)) {
        const text = droppedBoundText(k, v);
        if (text) bounds.push(text);
        continue;
      }
      if (k === "format" && typeof v === "string" && !ANTHROPIC_FORMATS.has(v)) continue;
      out[k] = walk(v);
    }
    if (out.type === "object" || "properties" in out) out.additionalProperties = false;
    if (bounds.length > 0) {
      const said = bounds.join("; ");
      out.description = typeof out.description === "string" && out.description ? `${out.description} (${said})` : said;
    }
    return out;
  };
  return walk(schema) as object;
}

// A 400 that is about the structured-output request itself (a model without structured outputs, or a
// schema the API cannot compile), rather than about the key, the model id or the size of the request.
function rejectsOutputFormat(status: number, body: string): boolean {
  return status === 400 && /output_config|output.format|json_schema|structured output|schema/i.test(body);
}

async function postAnthropic(body: Record<string, unknown>, apiKey: string, signal?: AbortSignal): Promise<Awaited<ReturnType<typeof fetch>>> {
  try {
    return await fetchWithRetry("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "Origin": "",
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") throw e;
    throw new Error(`Network error connecting to Anthropic: ${networkAwareMessage(e)}`);
  }
}

async function callAnthropicStructured(
  messages: Array<{ role: string; content: string }>,
  config: LLMConfig,
  schema: object,
  toolName: string,
  temperature: number,
  signal?: AbortSignal,
): Promise<ProviderResult> {
  if (!config.apiKey) throw new Error("Anthropic API key not set — go to Settings to add your key.");

  const systemMsg = messages.find((m) => m.role === "system");
  const chatMsgs = messages.filter((m) => m.role !== "system");

  const base: Record<string, unknown> = {
    model: config.model,
    max_tokens: 8096,
    ...anthropicRequestFields(config.model, temperature),
    messages: chatMsgs,
  };
  if (systemMsg) base.system = systemMsg.content;

  log.info("callAnthropicStructured", `model=${config.model} format=json_schema (${toolName})`);
  const response = await postAnthropic({ ...base, output_config: { format: { type: "json_schema", schema: anthropicOutputSchema(schema) } } }, config.apiKey, signal);

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    // Fallback: a model or schema the structured-outputs request does not work for gets the same call as
    // a forced tool, the path every Claude model before Sonnet 5.5 accepted.
    if (rejectsOutputFormat(response.status, text)) {
      log.warn("callAnthropicStructured", `output_config.format refused for ${config.model}; retrying with a forced tool`, { status: response.status, body: text.slice(0, 300) });
      return callAnthropicForcedTool(base, config.apiKey, schema, toolName, signal);
    }
    throw friendlyHttpError("Anthropic", response.status, text);
  }

  const json = await response.json();
  const blocks = (json.content ?? []) as Array<{ type: string; text?: string }>;
  // The JSON is in the text block; thinking blocks (Opus 5.5 and Fable 5.2 always think) are skipped.
  const raw = blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
  if (json.stop_reason && json.stop_reason !== "end_turn") log.warn("callAnthropicStructured", `stop_reason=${json.stop_reason}`);
  let parsed: unknown = null;
  try { parsed = tryParseJsonLenient(raw); } catch { parsed = null; }
  return { raw, parsed };
}

async function callAnthropicForcedTool(
  base: Record<string, unknown>,
  apiKey: string,
  schema: object,
  toolName: string,
  signal?: AbortSignal,
): Promise<ProviderResult> {
  const body: Record<string, unknown> = {
    ...base,
    tools: [{
      name: toolName,
      description: "Emit structured output matching the provided JSON schema.",
      input_schema: schema,
    }],
    tool_choice: { type: "tool", name: toolName },
  };

  const response = await postAnthropic(body, apiKey, signal);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw friendlyHttpError("Anthropic", response.status, text);
  }

  const json = await response.json();
  const blocks = (json.content ?? []) as Array<{ type: string; text?: string; input?: unknown }>;
  const toolUse = blocks.find((b) => b.type === "tool_use");
  if (toolUse && toolUse.input !== undefined) {
    return { raw: JSON.stringify(toolUse.input), parsed: toolUse.input };
  }
  const raw = blocks.map((b) => b.text ?? "").join("\n");
  return { raw, parsed: null };
}

/**
 * Schema-enforced structured output across providers.
 * Validates against the schema in TypeScript after API-native enforcement; repair-retries
 * up to `maxRepairAttempts` times on validation failure.
 */
export async function callLLMStructured<T>(
  messages: Array<{ role: string; content: string }>,
  config: LLMConfig,
  opts: StructuredOpts<T>,
): Promise<T> {
  const toolName = opts.toolName ?? "Output";
  const maxRepair = opts.maxRepairAttempts ?? 2;
  const temperature = opts.temperature ?? 0.2;

  // Tier-aware schema relaxation: scale minLength/minItems by the tier's minLengthScale.
  // The SAME relaxed schema is sent to the provider AND used for validation, so we can't
  // accept loose output we'd then reject locally.
  const tierScale = opts.tier ? TIER_BUDGETS[opts.tier].minLengthScale : 1.0;
  const effectiveSchema = scaleSchemaMinima(opts.schema, tierScale);

  // Per-call timeout from tier budget, halved for fast cloud APIs.
  // A single hung call shouldn't be allowed to stall a 5–10 min pipeline forever,
  // but local Ollama models can legitimately take 60–120s per structured call.
  const perCallTimeoutMs = effectivePerCallTimeoutMs(config.provider, opts.tier, config.model);

  // A cold model loads here, under its own budget, so perCallTimeoutMs times the answer and not the
  // load (warmOllamaModel). The caller's signal still ends the wait.
  try {
    await warmOllamaModel(config, { signal: opts.signal });
  } catch (e) {
    if (opts.signal?.aborted) throw new Error("Aborted");
    throw e;
  }

  let workingMessages = [...messages];
  let lastRaw = "";
  let lastIssues: string[] = [];

  for (let attempt = 0; attempt <= maxRepair; attempt++) {
    if (opts.signal?.aborted) throw new Error("Aborted");

    // Fresh per-attempt AbortController. Links to caller's signal (if any) AND a timer
    // bounded by perCallTimeoutMs. Either side firing aborts the provider call.
    const attemptController = new AbortController();
    const timer = setTimeout(() => attemptController.abort(), perCallTimeoutMs);
    const onParentAbort = () => attemptController.abort();
    if (opts.signal) {
      if (opts.signal.aborted) attemptController.abort();
      else opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    let result: ProviderResult;
    try {
      if (config.provider === "ollama") {
        result = await callOllamaStructured(workingMessages, config, effectiveSchema, temperature, attemptController.signal, opts.tools, opts.numPredict);
      } else if (config.provider === "openai") {
        result = await callOpenAIStructured(workingMessages, config, effectiveSchema, toolName, temperature, attemptController.signal);
      } else if (config.provider === "anthropic") {
        result = await callAnthropicStructured(workingMessages, config, effectiveSchema, toolName, temperature, attemptController.signal);
      } else {
        throw new Error(`Unknown provider "${config.provider}"`);
      }
    } catch (e) {
      // Surface a clear timeout message; otherwise propagate.
      const wasTimeout = attemptController.signal.aborted && !opts.signal?.aborted;
      const wasUserAbort = opts.signal?.aborted ?? false;
      if (wasUserAbort) throw new Error("Aborted");
      if (wasTimeout) {
        throw new Error(
          `LLM call timed out after ${perCallTimeoutMs / 1000}s (tier=${opts.tier ?? "default"}). ` +
          `The model may be too slow or hung; try a smaller model or check your Ollama server.`
        );
      }
      throw e;
    } finally {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onParentAbort);
    }

    lastRaw = result.raw;
    // `\text`, `\frac`, `\begin` written into a JSON string without a doubled backslash parse as a TAB,
    // form feed or backspace plus "ext"/"rac"/"egin". Every provider's reply goes through here.
    if (result.parsed !== null && result.parsed !== undefined) result = { ...result, parsed: repairLatexInValue(result.parsed) };

    const semantic = (value: unknown): string[] => {
      if (!opts.validate) return [];
      try {
        return opts.validate(value as T);
      } catch (e) {
        return [`validator threw: ${e instanceof Error ? e.message : String(e)}`];
      }
    };

    let issues: string[];
    if (result.parsed === null || result.parsed === undefined) {
      issues = ["response did not contain valid JSON"];
    } else {
      issues = validateAgainstSchema(result.parsed, effectiveSchema as Record<string, unknown>);
      // Only over-long strings wrong: shorten them at a sentence or word boundary (trimOverlongStrings)
      // and accept the result if it then passes the schema and the caller's checks. Otherwise the
      // length issues go to the repair prompt as before.
      if (opts.trimOverlong !== false && issues.length > 0 && issues.every((i) => TOO_LONG.test(i))) {
        const fit = trimOverlongStrings(result.parsed, effectiveSchema as Record<string, unknown>);
        if (fit && validateAgainstSchema(fit.value, effectiveSchema as Record<string, unknown>).length === 0) {
          const after = semantic(fit.value);
          if (after.length === 0) {
            log.warn("callLLMStructured", `trimmed ${fit.trimmed.length} over-long field(s) to the schema's maxLength (attempt ${attempt + 1})`,
              fit.trimmed.map((t) => `${t.path} ${t.from}→${t.to}`));
            return fit.value as T;
          }
          issues = [...issues, ...after];
        }
      }
      // Semantic validation runs only after structural schema passes — repair-retry handles both.
      if (issues.length === 0) issues = semantic(result.parsed);
    }

    if (issues.length === 0) {
      log.info("callLLMStructured", `OK on attempt ${attempt + 1}/${maxRepair + 1}`);
      return result.parsed as T;
    }

    lastIssues = issues;

    if (attempt < maxRepair) {
      opts.onProgress?.(`[repair ${attempt + 1}/${maxRepair}] ${lastIssues.slice(0, 2).join("; ")}`);
      log.warn("callLLMStructured", `Validation failed (attempt ${attempt + 1})`, lastIssues);
      workingMessages = [
        ...messages,
        { role: "assistant", content: lastRaw },
        { role: "user", content: `That output was invalid: ${lastIssues.slice(0, 5).join("; ")}. Re-emit ONLY valid JSON matching the schema and all stated requirements. No prose, no markdown fences.` },
      ];
    }
  }

  throw new Error(
    `Structured output failed after ${maxRepair + 1} attempts. Issues: ${lastIssues.join("; ")}. ` +
    `Last response (first 200 chars): "${lastRaw.slice(0, 200)}"`,
  );
}

// ─── Native tool-calling turn (v2 Phase 1) ────────────────────────────────────
// The kernel (TutorEngine) consumes ONE provider-agnostic event stream and never
// cares whether a provider truly streamed token-by-token or assembled a single
// response. This is the keystone of the v2 turn loop: text deltas and tool calls
// interleave from the same generator. A turn offered NO tools and NO temperature
// builds a request body byte-identical to streamChat's — so plain chat is unchanged
// (and the eval baseline holds when goldens opt out of tools).
//
// Decision: native provider tool-calling is PRIMARY (V2_DECISION_TOOLCALL.md, 0.98
// arg-compliance on gemma4:e4b). Schemas are zod in the tool layer; the kernel
// converts to JSON Schema via the dsl layer and hands us ProviderToolDef[], so
// llm.ts stays agnostic of the tool/UI layers above it.

// A tool as the provider sees it. `parameters` is already provider-ready JSON Schema
// (zod → toProviderJsonSchema, done by the caller).
// ─── Public: embeddings (notebook RAG, Phase 3) ──────────────────────────────
// One vector per input string, input order preserved. Embeddings are local-first: `config`
// comes from getEmbeddingConfig() (its provider/model ARE the embedding ones), independent of
// the chat model. Ollama and OpenAI expose batch endpoints; Anthropic has none, so the embedding
// provider defaults to Ollama (nomic-embed-text).
export async function embed(texts: string[], config: LLMConfig): Promise<number[][]> {
  if (texts.length === 0) return [];

  if (config.provider === "ollama") {
    const baseUrl = normalizeBase(config.ollamaUrl || "http://127.0.0.1:11434");
    const url = `${baseUrl}/api/embed`;
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetchWithRetry(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json", "Origin": "" },
        body: JSON.stringify({ model: config.model, input: texts }),
      });
    } catch (e) {
      log.error("embed", "Ollama unreachable", e);
      throw new Error(ollamaUnreachable(baseUrl, e));
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      if (response.status === 404) throw new Error(`Ollama embedding model "${config.model}" not found — run: ollama pull ${config.model}`);
      throw new Error(`Ollama embed error ${response.status}: ${text || "unknown"}`);
    }
    const json = await response.json();
    // /api/embed returns { embeddings: number[][] }; tolerate the legacy single { embedding }.
    const embeddings: number[][] = json.embeddings ?? (json.embedding ? [json.embedding] : []);
    if (!embeddings.length) throw new Error(`Ollama returned no embeddings for model "${config.model}".`);
    log.info("embed", `ollama ${config.model}: ${embeddings.length}×${embeddings[0]?.length ?? 0}`);
    return embeddings;
  }

  if (config.provider === "openai") {
    if (!config.apiKey) throw new Error("OpenAI API key not set — add it in Settings to use OpenAI embeddings.");
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetchWithRetry("https://api.openai.com/v1/embeddings", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${config.apiKey}` },
        body: JSON.stringify({ model: config.model, input: texts }),
      });
    } catch (e) {
      throw new Error(`Cannot reach OpenAI to embed: ${networkAwareMessage(e)}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`OpenAI embed error ${response.status}: ${text || "unknown"}`);
    }
    const json = await response.json();
    const data: Array<{ embedding: number[]; index: number }> = json.data ?? [];
    return [...data].sort((a, b) => a.index - b.index).map((d) => d.embedding); // preserve input order
  }

  // Anthropic has no embeddings endpoint.
  throw new Error(
    `Provider "${config.provider}" has no embeddings endpoint. Set the embedding provider to Ollama (nomic-embed-text) or OpenAI in Settings.`,
  );
}

export interface ProviderToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

// The neutral message shape the kernel works in. Each provider adapter translates it
// to that provider's wire format — reinjection of tool results differs by provider
// (OpenAI: `tool` role + tool_call_id; Anthropic: `user` msg w/ tool_result blocks;
// Ollama: `tool` role).
export interface NeutralMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: Array<{ id: string; name: string; args: unknown }>; // assistant turns that called tools
  tool_call_id?: string; // tool-result turns
  name?: string;         // tool name on tool-result turns
}

export type LLMTurnEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: unknown }
  // "stalled" = the stream went silent past the idle budget (distinct from "aborted", which is the
  // student pressing Stop). The kernel needs the difference: a stall means the reply is incomplete
  // through no fault of the user and should be marked as such, not persisted as a finished answer.
  | { type: "done"; finishReason: "stop" | "tool_calls" | "length" | "aborted" | "stalled" };

export interface TurnOpts {
  tools?: ProviderToolDef[];
  tier?: ModelTier;
  temperature?: number; // omitted from the request when undefined — keeps plain turns identical
  signal?: AbortSignal;
}

// How long to wait for the FIRST byte. Generous: on a cold Ollama this covers loading multiple GB of
// weights off a slow disk, which is the normal case on the hardware this app targets.
const FIRST_BYTE_TIMEOUT_MS = 120_000;
// How long to tolerate NO bytes once the stream is flowing. A model producing tokens — however
// slowly — resets this on every chunk, so generation speed no longer decides whether a turn survives.
const STALL_TIMEOUT_MS = 30_000;

// Combine the caller's AbortSignal with a STALL timer, for streaming calls.
//
// This replaces a wall-clock timeout (#86). The old version armed one setTimeout before the fetch and
// never reset it, so the budget was really "max total tokens ÷ tokens per second": at ~3 tok/s on a
// CPU box a 600-token answer needs ~200s against a 150s budget, and a perfectly healthy generation
// was killed mid-sentence. What we actually want to detect is a *hung* stream, not a slow one — so
// the timer measures silence, and every chunk bumps it.
//
// Non-streaming calls (callLLMStructured) keep their wall-clock budget: there is no stream to stall
// on, so elapsed time is the only signal available there.
function withStallSignal(
  signal: AbortSignal | undefined,
  opts: { firstByteMs?: number; idleMs?: number } = {},
) {
  const firstByteMs = opts.firstByteMs ?? FIRST_BYTE_TIMEOUT_MS;
  const idleMs = opts.idleMs ?? STALL_TIMEOUT_MS;
  const ctrl = new AbortController();
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => { stalled = true; ctrl.abort(); }, firstByteMs);

  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  return {
    signal: ctrl.signal,
    // Call on every chunk that carried bytes. Re-arms the clock at the (shorter) idle budget.
    bump: () => {
      if (timer === null) return; // already cleaned up
      clearTimeout(timer);
      timer = setTimeout(() => { stalled = true; ctrl.abort(); }, idleMs);
    },
    // True when WE aborted for silence, as opposed to the caller pressing Stop. Lets the kernel
    // distinguish "the model hung" from "the student cancelled".
    didStall: () => stalled,
    cleanup: () => {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      if (signal) signal.removeEventListener("abort", onAbort);
    },
  };
}

// Read one chunk, converting an abort into a normal terminal result.
//
// @tauri-apps/plugin-http errors the response stream when the signal fires (it calls
// `controller.error("Request cancelled")` on the ReadableStream), so `reader.read()` REJECTS rather
// than resolving `{done:true}` — and the rejection is a plain Error, not a DOMException named
// "AbortError", so the outer catch does not recognize it either. Left unhandled it throws straight
// out of the generator: the terminal `done` event is never yielded, `finishReason: "stalled"` is
// unreachable, and a cancellation reaches the user as a red error banner.
async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array; aborted: boolean }> {
  try {
    const r = await reader.read();
    return { done: !!r.done, value: r.value, aborted: false };
  } catch (e) {
    if (signal.aborted) return { done: true, aborted: true };
    throw e;
  }
}

// ── Minimal stream-chunk shapes (typed parsing, no `any`) ──
interface OllamaTurnChunk {
  error?: string;
  done?: boolean;
  // Ollama reports WHY it stopped here — "stop", "length" (hit num_ctx or num_predict), "load".
  // It was never parsed, so a reply truncated by the context limit was reported as a clean stop and
  // persisted as the tutor's finished answer. OpenAI and Anthropic both map their equivalent.
  done_reason?: string;
  message?: { content?: string; tool_calls?: Array<{ function?: { name?: string; arguments?: unknown } }> };
}
interface OpenAITurnChunk {
  choices?: Array<{
    delta?: { content?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
    finish_reason?: string | null;
  }>;
}
interface AnthropicTurnEvent {
  type?: string;
  index?: number;
  content_block?: { type?: string; id?: string; name?: string };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
  error?: { message?: string };
}

// ── Message translators (neutral → provider wire format) ──
function toOllamaTurnMessage(m: NeutralMessage): Record<string, unknown> {
  if (m.role === "assistant" && m.tool_calls?.length) {
    return {
      role: "assistant",
      content: m.content ?? "",
      tool_calls: m.tool_calls.map((tc) => ({ function: { name: tc.name, arguments: tc.args ?? {} } })),
    };
  }
  if (m.role === "tool") {
    return { role: "tool", content: m.content, ...(m.name ? { tool_name: m.name } : {}) };
  }
  return { role: m.role, content: m.content };
}

function toOpenAITurnMessage(m: NeutralMessage): Record<string, unknown> {
  if (m.role === "assistant" && m.tool_calls?.length) {
    return {
      role: "assistant",
      content: m.content || null,
      tool_calls: m.tool_calls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: cloudToolName(tc.name), arguments: JSON.stringify(tc.args ?? {}) },
      })),
    };
  }
  if (m.role === "tool") {
    return { role: "tool", tool_call_id: m.tool_call_id, content: m.content };
  }
  return { role: m.role, content: m.content };
}

// Anthropic: content-block translation + tool_results grouped into one user message
// (Anthropic expects all tool_results for a turn together).
function toAnthropicTurnMessages(messages: NeutralMessage[]): { system?: string; messages: Array<Record<string, unknown>> } {
  // Join EVERY system message, not just the first. The kernel's budget layer inserts an elision note
  // with role "system" mid-array when it trims history; taking only `find()` silently dropped it, so
  // on Anthropic the model was never told the conversation had been cut.
  const systemParts = messages.filter((m) => m.role === "system").map((m) => m.content).filter(Boolean);
  const system = systemParts.length ? systemParts.join("\n\n") : undefined;
  const out: Array<Record<string, unknown>> = [];
  let pendingToolResults: Array<Record<string, unknown>> = [];
  const flush = () => {
    if (pendingToolResults.length) {
      out.push({ role: "user", content: pendingToolResults });
      pendingToolResults = [];
    }
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      pendingToolResults.push({ type: "tool_result", tool_use_id: m.tool_call_id, content: m.content });
      continue;
    }
    flush();
    if (m.role === "assistant" && m.tool_calls?.length) {
      const content: Array<Record<string, unknown>> = [];
      if (m.content) content.push({ type: "text", text: m.content });
      for (const tc of m.tool_calls) content.push({ type: "tool_use", id: tc.id, name: cloudToolName(tc.name), input: tc.args ?? {} });
      out.push({ role: "assistant", content });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  flush();
  // Anthropic requires the first message to be a user turn and 400s otherwise. Nothing guaranteed
  // that before the budget layer existed (the array always began with the first user message), but a
  // trimmed window can now start anywhere — including on an assistant turn. Rather than drop it and
  // lose context, prepend a minimal user turn so the transcript stays intact and valid.
  if (out.length && out[0].role !== "user") {
    out.unshift({ role: "user", content: "(earlier conversation continues)" });
  }
  return { system, messages: out };
}

// Build Ollama's `options` object, or undefined when there is nothing to say.
//
// `num_ctx` is the whole point (#86): without it Ollama silently uses its own default window and
// truncates the front of the prompt — the system message and the <tools> manifest — with no error.
// `config.contextTokens` is populated by the caller from `detectModelProfile`, already clamped to
// min(model maximum, user setting).
//
// `num_predict` is capped at the context window. It used to be -1 (unbounded) on the belief that
// `num_ctx` bounds a runaway: "a looping model fills the window and stops". It does not. Ollama
// 0.40 shifts the context (discards the oldest half) and keeps generating. On 2026-11-06 phi4-mini
// looped on an Amharic question past 30,000 tokens in an 8,192 window. Dropping the HTTP request
// did not stop it either: the runner kept generating with no client attached until it was killed.
// The stall timer cannot help, because a looping model is never silent. On a shared center PC that
// is one bad answer holding the machine until someone restarts Ollama.
//
// The cap is the window, not a reply-length policy: no reply the student can read is longer than the
// context it was generated in, so this never truncates a real answer. A capped reply ends with
// done_reason "length", which the kernel already treats as a fragment.
//
// `keep_alive` is not an option: it rides on the request body (OLLAMA_KEEP_ALIVE, 30 minutes). Per
// request it sets how long the model stays in memory, not how much it takes. #86 held it back because
// it and num_ctx together produced `signal: killed` on a 4 GB machine, and a 30-minute stay overlaps
// more often with the embedding model being loaded. Not measured on 4 GB. The app unloads its models
// when the window closes (unloadOllamaModels).
/** Upper bound on generated tokens for one Ollama turn: the context window, or 8192 if unknown. */
export function ollamaMaxPredict(config: Pick<LLMConfig, "contextTokens">): number {
  return config.contextTokens && config.contextTokens > 0 ? Math.floor(config.contextTokens) : 8192;
}

function ollamaOptions(config: LLMConfig, opts: TurnOpts): Record<string, unknown> | undefined {
  const options: Record<string, unknown> = {};
  if (config.contextTokens && config.contextTokens > 0) options.num_ctx = Math.floor(config.contextTokens);
  // Sent EXPLICITLY rather than relying on Ollama's default, because that default is not something
  // this app can verify: the documented value is -1, but 128 ships as the default in a number of
  // modelfiles and older builds, and at 128 tokens every reply longer than ~96 words is cut off
  // mid-sentence with done_reason "length". Leaving it unset means the reply length is decided by
  // whichever Ollama a user happens to have installed.
  //
  // An earlier revision set this from the budget's reserve slice, which was worse than not setting it
  // at all — the reserve is a PLANNING figure for fitMessages, not a length policy, and using it as
  // one capped replies at ~460 words on the default window. The window itself is the right bound; see
  // the header comment for why -1 is not.
  options.num_predict = ollamaMaxPredict(config);
  if (opts.temperature !== undefined) options.temperature = opts.temperature;
  return options;
}

// ── Ollama tool-call parse failures ──
//
// Ollama parses a model's tool-call output itself, with a parser chosen from the model's template.
// When the model writes a malformed call, the parser fails and Ollama answers the whole request with
// an error instead of a reply: HTTP 500 with {"error": "..."} when nothing had been streamed yet, or
// an {"error": "..."} line in a 200 stream when something had. Observed on Ollama 0.40.15 with
// qwen3.5:4b: server log `qwen3.5 tool call parsing failed error="expected element type <function>
// but have <parameter>"`, then a 500 on /api/chat.
//
// The body carries only the parser's error, not Ollama's log message, so it is matched by shape:
//   - "expected element type <": Go's encoding/xml unmarshal error. The XML tool-call parsers
//     (qwen3-coder, qwen3.5) are the only XML Ollama reads on a chat turn.
//   - "tool call": the other parsers' errors name it ("invalid tool call: …",
//     "error parsing tool call: …", "incomplete GLM tool call: …").
// Only a request that declared tools can fail this way, so the caller checks that too.
const OLLAMA_TOOL_CALL_PARSE_ERROR = /^expected element type <|tool call/i;

/** True when an Ollama error message is its tool-call parser failing on the model's output. */
export function isOllamaToolCallParseFailure(ollamaError: string): boolean {
  return OLLAMA_TOOL_CALL_PARSE_ERROR.test(ollamaError.trim());
}

/**
 * Ollama could not parse the tool call the model wrote, and nothing from the request had reached the
 * caller. The message is the one this failure always had ("Ollama error 500: …"), so a caller that
 * does not handle it shows exactly what it showed before. The kernel retries the turn once without
 * tools (TutorEngine.ts).
 */
export class OllamaToolCallParseError extends Error {
  /** Ollama's own error text, e.g. "expected element type <function> but have <parameter>". */
  readonly ollamaError: string;
  constructor(message: string, ollamaError: string) {
    super(message);
    this.name = "OllamaToolCallParseError";
    this.ollamaError = ollamaError;
  }
}

/** The `error` field of an Ollama error body, or the raw text when the body is not that JSON. */
function ollamaErrorText(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === "string") return parsed.error;
  } catch { /* not JSON */ }
  return body;
}

// ── Tool names on the cloud wire (#262) ──
// OpenEdu's tool names are namespaced with a dot ("notebook.search"). Anthropic and OpenAI accept only
// letters, digits, "_" and "-" in a tool name and answer 400 otherwise, so a cloud request carries the
// name with each "." as "__", and a tool call coming back is mapped to the name of the offered tool it
// matches. Ollama accepts dots, so its requests are unchanged (benchmark baselines stay byte-identical).
export function cloudToolName(name: string): string {
  return name.replace(/\./g, "__");
}
export function localToolName(wire: string, offered?: ProviderToolDef[]): string {
  return offered?.find((t) => cloudToolName(t.name) === wire)?.name ?? wire;
}

// ── Tool-def builders (one per provider envelope) ──
function ollamaToolDefs(tools?: ProviderToolDef[]) {
  return tools?.length ? tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })) : undefined;
}
function openAIToolDefs(tools?: ProviderToolDef[]) {
  return tools?.length ? tools.map((t) => ({ type: "function", function: { name: cloudToolName(t.name), description: t.description, parameters: t.parameters } })) : undefined;
}
function anthropicToolDefs(tools?: ProviderToolDef[]) {
  return tools?.length ? tools.map((t) => ({ name: cloudToolName(t.name), description: t.description, input_schema: t.parameters })) : undefined;
}

// ── The public entry point ──
export async function* callLLMTurn(
  messages: NeutralMessage[],
  config: LLMConfig,
  opts: TurnOpts = {},
): AsyncGenerator<LLMTurnEvent> {
  log.info("callLLMTurn", `provider=${config.provider} model=${config.model} tools=${opts.tools?.length ?? 0}`);
  if (config.provider === "ollama") yield* streamOllamaTurn(messages, config, opts);
  else if (config.provider === "openai") yield* streamOpenAITurn(messages, config, opts);
  else if (config.provider === "anthropic") yield* streamAnthropicTurn(messages, config, opts);
  else throw new Error(`Unknown provider "${config.provider}" — check Settings.`);
}

async function* streamOllamaTurn(messages: NeutralMessage[], config: LLMConfig, opts: TurnOpts): AsyncGenerator<LLMTurnEvent> {
  const baseUrl = normalizeBase(config.ollamaUrl || "http://127.0.0.1:11434");
  // `think: false` here for the same reason as the structured path: this turn carries a tools manifest
  // and the kernel needs the tool call, not a monologue. Verified on qwen3.5:0.8b — a clean
  // notebook_search call with the right argument. If a reasoning-in-chat setting ever lands, this is
  // the one line it flips.
  const body: Record<string, unknown> = { model: config.model, messages: messages.map(toOllamaTurnMessage), stream: true, keep_alive: OLLAMA_KEEP_ALIVE, ...OLLAMA_THINK_OFF };
  // Ollama options. Before #86 this key was only ever set when a temperature was passed — which the
  // kernel never did — so every chat turn ran at the server's DEFAULT context window (4096) no matter
  // what the model supported, and the overflow was dropped silently from the front, taking the system
  // prompt and the <tools> manifest with it. That, not tool-call syntax, is why the floor model
  // "stopped using RAG" in long conversations.
  const options = ollamaOptions(config, opts);
  if (options) body.options = options;
  const tools = ollamaToolDefs(opts.tools);
  if (tools) body.tools = tools;

  // The load comes first, under its own budget (warmOllamaModel), so the first-byte clock below times
  // the prompt and not the weights coming off disk. Stop during the load ends the turn as aborted.
  try {
    await warmOllamaModel(config, { signal: opts.signal });
  } catch (e) {
    if (opts.signal?.aborted) { yield { type: "done", finishReason: "aborted" }; return; }
    throw e;
  }

  // The tier-aware first-byte budget stays as it was before the load moved out of it, so a slow
  // prefill is never cut shorter than it used to be. Past the first byte: silence, not elapsed time.
  const { signal, bump, didStall, cleanup } = withStallSignal(opts.signal, {
    firstByteMs: effectivePerCallTimeoutMs(config.provider, opts.tier),
  });
  try {
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json", "Origin": "" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      // tauri-plugin-http rejects a cancelled fetch with "Request canceled" (a bare string), never an
      // AbortError — so ask the signal, which covers both Stop and the first-byte stall timer.
      if (signal.aborted) { yield { type: "done", finishReason: didStall() ? "stalled" : "aborted" }; return; }
      log.error("streamOllamaTurn", "Ollama unreachable", e);
      throw new Error(ollamaUnreachable(baseUrl, e));
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      if (response.status === 404) throw new Error(`Ollama model "${config.model}" not found — run: ollama pull ${config.model}`);
      const message = `Ollama error ${response.status}: ${text || "unknown"}`;
      const ollamaError = ollamaErrorText(text);
      if (tools && isOllamaToolCallParseFailure(ollamaError)) throw new OllamaToolCallParseError(message, ollamaError);
      throw new Error(message);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Ollama returned no response stream.");
    const decoder = new TextDecoder();
    let lineBuffer = "";
    let yielded = false; // some text or tool call from this request has reached the caller
    let sawToolCall = false;
    let callIdx = 0;
    let doneReason: string | undefined;
    while (true) {
      let chunk: Awaited<ReturnType<typeof readChunk>>;
      try {
        chunk = await readChunk(reader, signal);
      } catch (e) {
        // The reply broke off mid-stream with no Stop: Ollama quit, crashed or restarted. What the
        // student already saw ends the turn as a stalled one, so it is saved with its marker
        // (persistedReply) instead of vanishing; with nothing shown yet, the turn names Ollama.
        log.error("streamOllamaTurn", "Ollama stream broke off", e);
        if (yielded) { yield { type: "done", finishReason: "stalled" }; return; }
        throw new Error(ollamaUnreachable(baseUrl));
      }
      if (chunk.aborted) { yield { type: "done", finishReason: didStall() ? "stalled" : "aborted" }; return; }
      if (chunk.done) break;
      bump(); // bytes arrived — the stream is alive, restart the silence clock
      lineBuffer += decoder.decode(chunk.value, { stream: true });
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let json: OllamaTurnChunk;
        try { json = JSON.parse(line) as OllamaTurnChunk; } catch { continue; }
        if (json.error) {
          // An error line after part of the reply reached the student (the model runner crashed or ran
          // out of memory; the server stays up and ends the 200 with it) ends the turn as a stalled one,
          // like the stream breaking off above: what was shown is saved with its marker.
          if (yielded) {
            log.error("streamOllamaTurn", "Ollama error mid-reply", json.error);
            yield { type: "done", finishReason: "stalled" };
            return;
          }
          // Typed only while nothing has reached the caller, so a retried reply never follows a shown one.
          if (tools && isOllamaToolCallParseFailure(json.error)) {
            throw new OllamaToolCallParseError(`Ollama error: ${json.error}`, json.error);
          }
          throw new Error(`Ollama error: ${json.error}`);
        }
        if (json.done && json.done_reason) doneReason = json.done_reason;
        if (json.message?.content) { yielded = true; yield { type: "text", delta: json.message.content }; }
        if (Array.isArray(json.message?.tool_calls)) {
          for (const tc of json.message.tool_calls) {
            yielded = true;
            sawToolCall = true;
            let args: unknown = tc.function?.arguments ?? {};
            if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* keep raw string */ } }
            yield { type: "tool_call", id: `call_${callIdx++}`, name: tc.function?.name ?? "", args };
          }
        }
      }
    }
    if (signal.aborted) { yield { type: "done", finishReason: didStall() ? "stalled" : "aborted" }; return; }
    // done_reason "length" means the model was cut off by num_ctx — a FRAGMENT, not an answer.
    yield { type: "done", finishReason: doneReason === "length" ? "length" : sawToolCall ? "tool_calls" : "stop" };
  } finally { cleanup(); }
}

async function* streamPlanTurn(messages: NeutralMessage[], config: LLMConfig, opts: TurnOpts): AsyncGenerator<LLMTurnEvent> {
  const token = await planToken();
  const planMessages: PlanMessage[] = messages.map((m) => ({
    role: m.role, content: m.content ?? "", tool_call_id: m.tool_call_id,
    tool_calls: m.tool_calls?.map((tc) => ({ id: tc.id, name: cloudToolName(tc.name), args: tc.args })),
  }));
  const tools = opts.tools?.map((t) => ({ name: cloudToolName(t.name), description: t.description, parameters: t.parameters }));
  const { signal, bump, didStall, cleanup } = withStallSignal(opts.signal, { firstByteMs: 60_000, idleMs: 20_000 });
  let yielded = false;
  try {
    for await (const ev of streamResponses({ model: config.model, messages: planMessages, tools }, token, planFetch, signal)) {
      bump();
      if (ev.type === "tool_call") { yielded = true; yield { type: "tool_call", id: ev.id, name: localToolName(ev.name, opts.tools), args: ev.args }; }
      else if (ev.type === "text") { yielded = true; yield ev; }
      else yield ev;
    }
    if (signal.aborted) yield { type: "done", finishReason: didStall() ? "stalled" : "aborted" };
  } catch (e) {
    if (signal.aborted) { yield { type: "done", finishReason: didStall() ? "stalled" : "aborted" }; return; }
    // A reply that broke off after some of it was shown is kept, marked, like the other providers.
    if (yielded && e instanceof Error && (e as { code?: string }).code === "interrupted") { yield { type: "done", finishReason: "stalled" }; return; }
    throw e;
  } finally { cleanup(); }
}

async function* streamOpenAITurn(messages: NeutralMessage[], config: LLMConfig, opts: TurnOpts): AsyncGenerator<LLMTurnEvent> {
  if (config.openaiPlan) { yield* streamPlanTurn(messages, config, opts); return; }
  if (!config.apiKey) throw new Error("OpenAI API key not set — go to Settings and add your key.");
  const body: Record<string, unknown> = {
    model: config.model, messages: messages.map(toOpenAITurnMessage), stream: true, ...openAIRequestFields(config.model, opts.temperature),
  };
  const tools = openAIToolDefs(opts.tools); // the Ollama envelope, with cloud-safe names
  if (tools) { body.tools = tools; body.tool_choice = "auto"; }

  // Cloud is fast; a silent stream there is a real hang, so tighten both clocks.
  const { signal, bump, didStall, cleanup } = withStallSignal(opts.signal, { firstByteMs: 60_000, idleMs: 20_000 });
  try {
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${config.apiKey}`, "Origin": "" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") { yield { type: "done", finishReason: "aborted" }; return; }
      throw new Error(networkAwareMessage(e));
    }
    if (!response.ok) { const text = await response.text().catch(() => ""); throw friendlyHttpError("OpenAI", response.status, text); }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("OpenAI returned no response stream.");
    const decoder = new TextDecoder();
    let buffer = "";
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: "stop" | "tool_calls" | "length" = "stop";
    while (true) {
      const chunk = await readChunk(reader, signal);
      if (chunk.aborted) { yield { type: "done", finishReason: didStall() ? "stalled" : "aborted" }; return; }
      if (chunk.done) break;
      bump(); // bytes arrived — the stream is alive, restart the silence clock
      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") continue;
        let json: OpenAITurnChunk;
        try { json = JSON.parse(data) as OpenAITurnChunk; } catch { continue; }
        const choice = json.choices?.[0];
        if (!choice) continue;
        if (choice.delta?.content) yield { type: "text", delta: choice.delta.content };
        if (Array.isArray(choice.delta?.tool_calls)) {
          for (const tc of choice.delta.tool_calls) {
            const idx = tc.index ?? 0;
            const cur = toolAcc.get(idx) ?? { id: "", name: "", args: "" };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name = tc.function.name;
            if (tc.function?.arguments) cur.args += tc.function.arguments;
            toolAcc.set(idx, cur);
          }
        }
        if (choice.finish_reason === "tool_calls" || choice.finish_reason === "length") finishReason = choice.finish_reason;
      }
    }
    if (signal.aborted) { yield { type: "done", finishReason: didStall() ? "stalled" : "aborted" }; return; }
    let fallbackIdx = 0;
    for (const [, c] of toolAcc) {
      let parsed: unknown = {};
      if (c.args) {
        try { parsed = JSON.parse(c.args); }
        catch { try { parsed = JSON.parse(sanitizeJsonEscapes(c.args)); } catch { parsed = {}; } }
      }
      yield { type: "tool_call", id: c.id || `call_${fallbackIdx++}`, name: localToolName(c.name, opts.tools), args: parsed };
    }
    yield { type: "done", finishReason: toolAcc.size > 0 && finishReason === "stop" ? "tool_calls" : finishReason };
  } finally { cleanup(); }
}

async function* streamAnthropicTurn(messages: NeutralMessage[], config: LLMConfig, opts: TurnOpts): AsyncGenerator<LLMTurnEvent> {
  if (!config.apiKey) throw new Error("Anthropic API key not set — go to Settings and add your key.");
  const { system, messages: amsgs } = toAnthropicTurnMessages(messages);
  const body: Record<string, unknown> = { model: config.model, max_tokens: 8096, stream: true, messages: amsgs };
  if (system) body.system = system;
  Object.assign(body, anthropicRequestFields(config.model, opts.temperature));
  const tools = anthropicToolDefs(opts.tools);
  if (tools) body.tools = tools;

  // Cloud is fast; a silent stream there is a real hang, so tighten both clocks.
  const { signal, bump, didStall, cleanup } = withStallSignal(opts.signal, { firstByteMs: 60_000, idleMs: 20_000 });
  try {
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": config.apiKey, "anthropic-version": "2023-06-01", "Origin": "" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") { yield { type: "done", finishReason: "aborted" }; return; }
      throw new Error(networkAwareMessage(e));
    }
    if (!response.ok) { const text = await response.text().catch(() => ""); throw friendlyHttpError("Anthropic", response.status, text); }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Anthropic returned no response stream.");
    const decoder = new TextDecoder();
    let buffer = "";
    const toolBlocks = new Map<number, { id: string; name: string; json: string }>();
    let finishReason: "stop" | "tool_calls" | "length" = "stop";
    while (true) {
      const chunk = await readChunk(reader, signal);
      if (chunk.aborted) { yield { type: "done", finishReason: didStall() ? "stalled" : "aborted" }; return; }
      if (chunk.done) break;
      bump(); // bytes arrived — the stream is alive, restart the silence clock
      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        let evt: AnthropicTurnEvent;
        try { evt = JSON.parse(trimmed.slice(5).trim()) as AnthropicTurnEvent; } catch { continue; }
        if (evt.type === "error") throw new Error(`Anthropic stream error: ${evt.error?.message ?? "unknown"}`);
        if (evt.type === "content_block_start" && evt.content_block?.type === "tool_use" && evt.index !== undefined) {
          toolBlocks.set(evt.index, { id: evt.content_block.id ?? `call_${evt.index}`, name: evt.content_block.name ?? "", json: "" });
        } else if (evt.type === "content_block_delta" && evt.index !== undefined) {
          if (evt.delta?.type === "text_delta" && evt.delta.text) yield { type: "text", delta: evt.delta.text };
          if (evt.delta?.type === "input_json_delta" && evt.delta.partial_json !== undefined) {
            const b = toolBlocks.get(evt.index);
            if (b) b.json += evt.delta.partial_json;
          }
        } else if (evt.type === "content_block_stop" && evt.index !== undefined) {
          const b = toolBlocks.get(evt.index);
          if (b) {
            let parsed: unknown = {};
            if (b.json) { try { parsed = JSON.parse(b.json); } catch { parsed = {}; } }
            yield { type: "tool_call", id: b.id, name: localToolName(b.name, opts.tools), args: parsed };
          }
        } else if (evt.type === "message_delta" && evt.delta?.stop_reason) {
          const sr = evt.delta.stop_reason;
          finishReason = sr === "tool_use" ? "tool_calls" : sr === "max_tokens" ? "length" : "stop";
        }
      }
    }
    if (signal.aborted) { yield { type: "done", finishReason: didStall() ? "stalled" : "aborted" }; return; }
    yield { type: "done", finishReason };
  } finally { cleanup(); }
}

// ─── Preflight: prove the model can emit structured JSON ─────────────────────
// Tiny probe call (name + age) used as step 0 of course generation. Hard-blocks
// the pipeline when the chosen model can't satisfy the schema reliably — so a
// user picking, say, a too-small Ollama model finds out in seconds instead of
// 5–20 minutes into a doomed run.

export interface PreflightResult {
  ok: boolean;
  /** The raw failure, for the log. Screens show plain-language.ts preflightMessage instead. */
  reason?: string;
  /** The probe ran out of time: a cold model still loading, not a model that can't do the job. */
  timedOut?: boolean;
  detectedTier?: ModelTier;
}

const PREFLIGHT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "age"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 40 },
    age: { type: "integer", minimum: 0, maximum: 150 },
  },
} as const;

// 90s ceiling for the answer. The model load is no longer inside it: a CPU-only 8 GB box took 88 s
// to load gemma4:e2b, and the check failed the first Create course of the day. warmOllamaModel loads
// it first, under its own 5-minute budget, and a load past that reads as a timeout like this one.
const PREFLIGHT_TIMEOUT_MS = 90_000;

export async function preflightStructuredOutput(config: LLMConfig): Promise<PreflightResult> {
  const tier = await detectModelTier(config).catch(() => undefined);

  try {
    await warmOllamaModel(config);
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    log.warn("preflight", `Failed: ${raw}`);
    return { ok: false, reason: raw, timedOut: true, detectedTier: tier };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PREFLIGHT_TIMEOUT_MS);

  try {
    log.info("preflight", `Probing ${config.provider}/${config.model}...`);
    const result = await callLLMStructured<{ name: string; age: number }>(
      [{ role: "user", content: "Emit a JSON object with the name and age of a fictional person. Name must be 1+ characters, age must be an integer 0-150." }],
      config,
      {
        schema: PREFLIGHT_SCHEMA,
        toolName: "person",
        maxRepairAttempts: 1, // tight — don't burn budget here; we're just checking capability
        signal: controller.signal,
      },
    );
    log.info("preflight", `OK — model returned ${JSON.stringify(result)}`);
    return { ok: true, detectedTier: tier };
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    // Ask the signal, not the message text: only this check's own timer aborts it.
    const timedOut = controller.signal.aborted;
    log.warn("preflight", `Failed: ${raw}`);
    return {
      ok: false,
      reason: timedOut ? `Model did not respond within ${PREFLIGHT_TIMEOUT_MS / 1000}s.` : raw,
      timedOut,
      detectedTier: tier,
    };
  } finally {
    clearTimeout(timer);
  }
}

// ─── Dev-only smoke test: window.__testStructured(provider, model) ────────────
// Temporary harness for verifying the structured-output plumbing per provider.
// Remove in Commit 5 cleanup.
if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__testStructured = async (
    provider: "ollama" | "openai" | "anthropic",
    model: string,
    apiKey?: string,
    ollamaUrl?: string,
  ) => {
    const config: LLMConfig = { provider, model, apiKey, ollamaUrl };
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["name", "age"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 40 },
        age: { type: "integer", minimum: 0, maximum: 150 },
      },
    };
    try {
      const result = await callLLMStructured<{ name: string; age: number }>(
        [{ role: "user", content: "Emit a JSON object with the name and age of a fictional person." }],
        config,
        { schema, toolName: "person", onProgress: (m) => console.log(`[smoke] ${m}`) },
      );
      console.log(`[smoke] ✓ ${provider}/${model}:`, result);
      return result;
    } catch (e) {
      console.error(`[smoke] ✗ ${provider}/${model}:`, e);
      throw e;
    }
  };

  // ─── Dev-only smoke test: window.__testSanitize() ─────────────────────────
  // Regression check for sanitizeJsonEscapes — the four known-broken inputs
  // small models emit (\alpha, \frac, \text{c}, \sum) plus two valid-escape
  // cases that must round-trip untouched. Asserts idempotency on every case.
  (window as unknown as Record<string, unknown>).__testSanitize = () => {
    const cases: Array<[string, string]> = [
      [String.raw`{"x":"\alpha"}`,        String.raw`{"x":"\\alpha"}`],
      [String.raw`{"x":"\frac{1}{2}"}`,   String.raw`{"x":"\\frac{1}{2}"}`],
      [String.raw`{"x":"\text{c}"}`,      String.raw`{"x":"\\text{c}"}`],
      [String.raw`{"x":"\sum_i x_i"}`,    String.raw`{"x":"\\sum_i x_i"}`],
      [String.raw`{"x":"line\nbreak"}`,   String.raw`{"x":"line\nbreak"}`],
      [String.raw`{"x":"quote\"inside"}`, String.raw`{"x":"quote\"inside"}`],
    ];
    const results = cases.map(([input, expected]) => {
      const got = sanitizeJsonEscapes(input);
      const idempotent = sanitizeJsonEscapes(got) === got;
      return { input, expected, got, ok: got === expected && idempotent };
    });
    console.table(results);
    const allOk = results.every((r) => r.ok);
    console.log(allOk ? "[sanitize] ✓ all cases pass" : "[sanitize] ✗ failures above");
    return allOk;
  };
}

// ─── Fetch available Ollama models ────────────────────────────────────────────
// ─── Model download (first-run onboarding, #92) ───────────────────────────────
// Without this the honest first instruction is "open a terminal and run ollama pull", which is where
// most new users stop — and on the hardware this project aims at there may not be a terminal-literate
// person in the building. /api/pull streams NDJSON progress, so the download is visible rather than a
// frozen window.

export interface PullProgress {
  /** Ollama's own status line, e.g. "pulling manifest", "downloading sha256:…", "success". */
  status: string;
  /** 0..1 when Ollama reports byte counts; undefined during the manifest/verify phases. */
  fraction?: number;
  completedBytes?: number;
  totalBytes?: number;
}

interface OllamaPullChunk {
  status?: string;
  error?: string;
  total?: number;
  completed?: number;
}

/**
 * Pull a model, reporting progress. Resolves when the pull succeeds; throws with a useful message
 * otherwise.
 *
 * Note this deliberately does NOT use the stall timer: a model pull is minutes of sustained transfer
 * on a slow connection, and "no bytes for 30s" is a normal hiccup there rather than a hung stream.
 * The caller's abort signal is the way out.
 */
export async function pullOllamaModel(
  model: string,
  ollamaUrl: string,
  onProgress?: (p: PullProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const base = normalizeBase(ollamaUrl || "http://127.0.0.1:11434");
  log.info("pullOllamaModel", `POST ${base}/api/pull ${model}`);

  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch(`${base}/api/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json", "Origin": "" },
      body: JSON.stringify({ model, stream: true }),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    log.error("pullOllamaModel", "Ollama unreachable", e);
    throw new Error(ollamaUnreachable(base, e));
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Ollama could not start the download (${response.status}): ${text || "unknown error"}`);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error("Ollama returned no download stream.");
  const decoder = new TextDecoder();
  let buffer = "";
  let sawSuccess = false;

  while (true) {
    const chunk = await readChunk(reader, signal ?? new AbortController().signal);
    if (chunk.aborted) throw new Error("Download cancelled.");
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let json: OllamaPullChunk;
      try { json = JSON.parse(line) as OllamaPullChunk; } catch { continue; }
      // Ollama reports a failed pull in-band on a 200 response — a missing model name arrives here,
      // not as an HTTP error, so this is the only place it can be caught.
      if (json.error) throw new Error(json.error);
      if (json.status === "success") sawSuccess = true;
      onProgress?.({
        status: json.status ?? "",
        fraction: json.total && json.completed !== undefined ? json.completed / json.total : undefined,
        completedBytes: json.completed,
        totalBytes: json.total,
      });
    }
  }

  if (!sawSuccess) throw new Error(`Download of "${model}" ended without confirming success.`);
}

export async function getOllamaModels(ollamaUrl: string): Promise<{ models: string[]; error?: string }> {
  const base = normalizeBase(ollamaUrl || "http://127.0.0.1:11434");
  log.info("getOllamaModels", `GET ${base}/api/tags`);
  try {
    const response = await fetch(`${base}/api/tags`, {
      method: "GET",
      headers: {
        "Accept": "application/json",
        "Origin": "", // suppress tauri-plugin-http injected Origin header
      },
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const error = `HTTP ${response.status}${text ? `: ${text.slice(0, 120)}` : ""}`;
      log.warn("getOllamaModels", error);
      return { models: [], error };
    }
    const json = await response.json();
    const models = (json.models ?? []).map((m: { name: string }) => m.name);
    log.info("getOllamaModels", `Found ${models.length} models`, models);
    return { models };
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    // The plugin's refusal of the address was shown word for word in Settings (TerraTutor's click test 2026-11-19).
    const error = scopeRefused(e) ? OLLAMA_ADDRESS_NOT_ALLOWED : raw.includes("connect") || raw.includes("refused") || raw.includes("network") || raw.includes("fetch")
      ? `Connection refused — is Ollama running? Try: ollama serve`
      : raw.slice(0, 150);
    log.warn("getOllamaModels", "Connection failed", e);
    return { models: [], error };
  }
}
