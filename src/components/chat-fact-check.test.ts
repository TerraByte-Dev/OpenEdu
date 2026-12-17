// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import libRs from "../../src-tauri/src/lib.rs?raw";
import type { TutorTurnResult } from "../lib/kernel";
import type { Syllabus } from "../types";

// The real ChatTab on the real db.ts (the in-memory SQLite stand-in the db tests use): a finished reply
// that states facts gets a background fact check (lib/ask/reply-check.ts) through the same structured call
// the app makes, and a statement the checker calls false gets a note under the reply with the correction.
// The 2026-12-17 Cas9 PAM error, in chat where it happened. The tutor turn and the checker's reply are
// stand-ins; everything between them is the app's.

type Sqlite = {
  exec(sql: string): void;
  prepare(sql: string): { all(...p: unknown[]): unknown[]; run(...p: unknown[]): unknown };
};
let sqlite: Sqlite;

const bind = (sql: string) => sql.replace(/\$(\d+)/g, "?$1");
vi.mock("@tauri-apps/plugin-sql", () => ({
  default: {
    load: async () => ({
      select: async (sql: string, params: unknown[] = []) => sqlite.prepare(bind(sql)).all(...params),
      execute: async (sql: string, params: unknown[] = []) => { sqlite.prepare(bind(sql)).run(...params); },
    }),
  },
}));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-store", () => ({ Store: { load: vi.fn() } }));
vi.mock("../lib/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/store")>(),
  getChatTurnConfig: vi.fn(async () => ({
    config: { provider: "ollama", model: "gemma4:e2b", ollamaUrl: "http://127.0.0.1:11434", contextTokens: 8192 },
    profile: { tier: "tiny", contextTokens: 8192, supportsTools: false },
  })),
  getRetrievalMode: vi.fn(async () => "off"),
  getReadAloudAuto: vi.fn(async () => null),
}));
const structured = vi.fn();
vi.mock("../lib/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/llm")>(),
  callLLMStructured: (...args: unknown[]) => structured(...args),
}));
vi.mock("../lib/knowledge", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/knowledge")>(),
  updateKnowledgeFiles: vi.fn(async () => {}),
}));
Element.prototype.scrollIntoView = () => {}; // jsdom has no layout

const { default: ChatTab } = await import("./ChatTab");
const { setActiveLearnerId, createCourse, createChatThread, saveChatMessage } = await import("../lib/db");
const { DEFAULT_LEARNER_ID } = await import("../lib/learners");
const { tutorEngine } = await import("../lib/kernel");
const { REPLY_CHECK_TITLE } = await import("../lib/ask/reply-check");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function openDb(): Promise<void> {
  const spec = "node:sqlite"; // not a literal: keeps tsc from needing @types/node
  const { DatabaseSync } = await import(/* @vite-ignore */ spec);
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const re = /version:\s*(\d+),\s*description:\s*"(?:[^"\\]|\\.)*",\s*sql:\s*"((?:[^"\\]|\\.)*)"/g;
  for (const m of libRs.matchAll(re)) sqlite.exec(m[2].replace(/\\(.)/g, "$1"));
}

let root: Root;
let host: HTMLDivElement;
let courseId = "";
let threadId = "";

beforeEach(async () => {
  vi.restoreAllMocks();
  await openDb();
  setActiveLearnerId(DEFAULT_LEARNER_ID);
  courseId = (await createCourse("Fractions", "fractions")).id;
  threadId = (await createChatThread(courseId, 1, "fractions")).id;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

// Part-way through the level: under a reply that asks something, the chip is offered outside a check.
const syllabus = {
  id: "s1", course_id: "c1", level: 1, title: "Level 1", description: "", learning_objectives: [],
  subtopics: [
    { id: "1.1", title: "Halves", key_concepts: [], practice_type: "", mastered: true },
    { id: "1.2", title: "Quarters", key_concepts: [], practice_type: "", mastered: false },
  ],
  assessment_criteria: [], estimated_hours: 1, generated_at: "",
} as unknown as Syllabus;

async function open(messages: ReadonlyArray<readonly ["user" | "assistant", string]>): Promise<void> {
  for (const [role, text] of messages) await saveChatMessage(courseId, role, text, 1, threadId);
  const course = { id: courseId, title: "Fractions", topic: "fractions", current_level: 1, status: "active" as const, generation_state: null, created_at: "", updated_at: "" };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(ChatTab, {
      courseId, course, level: 1, currentSyllabus: syllabus, threadId,
      onThreadCreated: () => {}, onThreadActivity: () => {}, learnerId: DEFAULT_LEARNER_ID, grade: null,
    }));
  });
  await vi.waitFor(() => { if (!host.textContent?.includes(messages[0][1])) throw new Error("transcript not loaded yet"); });
}

const result = (text: string): TutorTurnResult => ({
  text, stopReason: "complete", toolCalls: [], usedKnowledgeUpdate: false, grounding: { hits: [], trace: null },
  usedHits: [], replyChoices: null,
} as unknown as TutorTurnResult);

const button = (label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent?.trim().endsWith(label)) ?? null;
const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Message to your tutor"]')!;

async function type(text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function send(): Promise<void> {
  await act(async () => { button("Send")!.click(); });
  // The turn has ended once the box takes input again.
  await vi.waitFor(() => { if (input().disabled || host.querySelector('button[aria-label="Stop generating"]')) throw new Error("turn still running"); });
}

const CAS9 = "Cas9 finds its target in two steps. First, the guide RNA recognizes the PAM sequence (NGG) by base pairing with it. Then the guide RNA pairs with the 20 letters next to the PAM, and Cas9 cuts both strands.";

/** The checker's verdicts: the statement containing `bad` is false, the rest are ok. */
function verdicts(bad: string) {
  return async (messages: { content: string }[]) => {
    const lines = messages[0].content.split("\n").filter((l) => /^\d+\. /.test(l));
    return {
      verdicts: lines.map((l) => {
        const id = Number(l.split(".")[0]);
        return l.includes(bad)
          ? { id, verdict: "false", correction: "The Cas9 protein itself reads the PAM; base pairing is the guide RNA with the target DNA." }
          : { id, verdict: "ok", correction: "" };
      }),
    };
  };
}

describe("Chat: the fact check under a reply", () => {
  it("marks the Cas9 PAM error under the reply, with the correction, and puts the question back in the box", async () => {
    structured.mockReset().mockImplementation(verdicts("base pairing with it"));
    vi.spyOn(tutorEngine, "run").mockResolvedValueOnce(result(CAS9));
    await open([["user", "hi"], ["assistant", "Hello! What would you like to learn?"]]);
    await type("how does Cas9 find where to cut?");
    await send();
    await vi.waitFor(() => { if (!host.textContent?.includes(REPLY_CHECK_TITLE)) throw new Error("no note yet"); });
    const note = host.querySelector('[role="note"]')!;
    expect(note.textContent).toContain("recognizes the PAM sequence");
    expect(note.textContent).toContain("protein itself reads the PAM");
    // A fresh context: the checker got the question and the statements, not the tutor's system prompt.
    const prompt = structured.mock.calls[0][0][0].content as string;
    expect(prompt).toContain('A student asked: "how does Cas9 find where to cut?"');
    expect(structured.mock.calls[0][0]).toHaveLength(1);
    // Nothing is sent: the box holds the question until the learner sends it.
    await act(async () => { button("Ask the tutor about this")!.click(); });
    expect(input().value).toContain("Is this right?");
    expect(input().value).toContain("recognizes the PAM sequence");
  });

  it("shows nothing when the check finds no error", async () => {
    structured.mockReset().mockImplementation(verdicts("no such words"));
    vi.spyOn(tutorEngine, "run").mockResolvedValueOnce(result(CAS9));
    await open([["user", "hi"], ["assistant", "Hello! What would you like to learn?"]]);
    await type("how does Cas9 find where to cut?");
    await send();
    await vi.waitFor(() => expect(structured).toHaveBeenCalledTimes(1));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(host.textContent).not.toContain(REPLY_CHECK_TITLE);
  });

  it("does not check a Socratic reply or the reply to a safety disclosure", async () => {
    structured.mockReset().mockImplementation(verdicts("x"));
    vi.spyOn(tutorEngine, "run")
      .mockResolvedValueOnce(result("Good thinking! What do you think the enzyme needs to see before it cuts?"))
      .mockResolvedValueOnce(result("Thank you for telling me. Hurting yourself is serious and you deserve help. A grown-up you trust can help you right now."));
    await open([["user", "hi"], ["assistant", "Hello! What would you like to learn?"]]);
    await type("how does Cas9 cut?");
    await send();
    await type("I keep hurting myself");
    await send();
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(structured).not.toHaveBeenCalled();
  });
});
