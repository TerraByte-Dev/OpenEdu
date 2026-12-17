// Ask: the answer to a one-off question, as a small structured page instead of a six-level course.
//
// A course is the right tool for "teach me Spanish". It is the wrong tool for "how does Cas9 know where to
// cut?": that learner wants one clear answer in under a minute, a way to check they got it, and the option
// to go deeper. Building a course for it costs minutes of model calls and buries the answer under a
// syllabus. An Explainer is that one answer, as DATA: a short answer, a few steps revealed one at a time,
// key terms, an optional diagram, one check question with its key, and follow-up questions.
//
// The model only fills fields. Code draws every interactive part (AskPanel.tsx in the app, page-html.ts for
// a saved page), so a small local model never writes HTML or script, and nothing it writes can run.
// Pure: no Tauri, no React, no model calls (ask.ts makes those).

export interface ExplainerStep { heading: string; body: string }
export interface ExplainerTerm { term: string; meaning: string }
export interface ExplainerCheck { question: string; choices: string[]; answer_index: number; why: string }
export interface CompareRow { aspect: string; left: string; right: string }
export interface ExplainerCompare { left: string; right: string; rows: CompareRow[] }
export interface TimelineEvent { when: string; what: string }
export interface ExplainerOrder { prompt: string; items: string[] }

/**
 * The page's main interactive, picked by the model to fit the question (the template library):
 * - steps: a process or mechanism, revealed one step at a time ("how does Cas9 find where to cut?")
 * - compare: two things side by side, one aspect per row ("mitosis vs meiosis")
 * - timeline: events in time order ("what led to the French Revolution?")
 * - order: the learner puts the steps in order themselves, then checks ("what are the steps of long division?")
 * Every template keeps the short answer, the steps, the terms and the check question; the template adds its
 * own block. Unused blocks stay empty, so the schema has no unions (small models and the schema subset
 * llm.ts supports both stay happy).
 */
export const TEMPLATES = ["steps", "compare", "timeline", "order"] as const;
export type ExplainerTemplate = (typeof TEMPLATES)[number];

export interface Explainer {
  template: ExplainerTemplate;
  title: string;
  answer: string;
  steps: ExplainerStep[];
  terms: ExplainerTerm[];
  /** Mermaid source for one small diagram, or "" for none. Drawn through MermaidBlock (its own guards). */
  diagram: string;
  check: ExplainerCheck;
  deeper: string[];
  compare: ExplainerCompare;
  timeline: TimelineEvent[];
  order: ExplainerOrder;
}

export const EXPLAINER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["template", "title", "answer", "steps", "terms", "diagram", "check", "deeper", "compare", "timeline", "order"],
  properties: {
    template: { type: "string", enum: [...TEMPLATES] },
    title: { type: "string", minLength: 3, maxLength: 80 },
    answer: { type: "string", minLength: 20, maxLength: 500 },
    steps: {
      type: "array", minItems: 2, maxItems: 5,
      items: {
        type: "object", additionalProperties: false, required: ["heading", "body"],
        properties: {
          heading: { type: "string", minLength: 2, maxLength: 70 },
          body: { type: "string", minLength: 20, maxLength: 600 },
        },
      },
    },
    terms: {
      type: "array", minItems: 0, maxItems: 4,
      items: {
        type: "object", additionalProperties: false, required: ["term", "meaning"],
        properties: {
          term: { type: "string", minLength: 1, maxLength: 50 },
          meaning: { type: "string", minLength: 5, maxLength: 240 },
        },
      },
    },
    diagram: { type: "string", maxLength: 1200 },
    check: {
      type: "object", additionalProperties: false, required: ["question", "choices", "answer_index", "why"],
      properties: {
        question: { type: "string", minLength: 8, maxLength: 240 },
        choices: { type: "array", minItems: 3, maxItems: 4, items: { type: "string", minLength: 1, maxLength: 160 } },
        answer_index: { type: "integer", minimum: 0, maximum: 3 },
        why: { type: "string", minLength: 10, maxLength: 400 },
      },
    },
    deeper: { type: "array", minItems: 0, maxItems: 3, items: { type: "string", minLength: 8, maxLength: 140 } },
    compare: {
      type: "object", additionalProperties: false, required: ["left", "right", "rows"],
      properties: {
        left: { type: "string", maxLength: 60 },
        right: { type: "string", maxLength: 60 },
        rows: {
          type: "array", minItems: 0, maxItems: 7,
          items: {
            type: "object", additionalProperties: false, required: ["aspect", "left", "right"],
            properties: {
              aspect: { type: "string", minLength: 1, maxLength: 60 },
              left: { type: "string", minLength: 1, maxLength: 200 },
              right: { type: "string", minLength: 1, maxLength: 200 },
            },
          },
        },
      },
    },
    timeline: {
      type: "array", minItems: 0, maxItems: 8,
      items: {
        type: "object", additionalProperties: false, required: ["when", "what"],
        properties: { when: { type: "string", minLength: 1, maxLength: 40 }, what: { type: "string", minLength: 5, maxLength: 240 } },
      },
    },
    order: {
      type: "object", additionalProperties: false, required: ["prompt", "items"],
      properties: {
        prompt: { type: "string", maxLength: 160 },
        items: { type: "array", minItems: 0, maxItems: 7, items: { type: "string", minLength: 2, maxLength: 140 } },
      },
    },
  },
} as const;

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Cross-field rules the schema can't say. Returned strings go back to the model as a repair prompt
 * (callLLMStructured's `validate`), so they are written as instructions.
 */
export function explainerIssues(e: Explainer): string[] {
  const issues: string[] = [];
  const { choices, answer_index } = e.check;
  if (!Number.isInteger(answer_index) || answer_index < 0 || answer_index >= choices.length) {
    issues.push(`check.answer_index must point at one of the ${choices.length} choices (0 to ${choices.length - 1}).`);
  }
  const seen = new Set<string>();
  for (const c of choices) {
    const k = norm(c);
    if (seen.has(k)) issues.push(`check.choices must all be different; "${c.trim()}" appears twice.`);
    seen.add(k);
  }
  if (choices.some((c) => /^(all|none) of the above$/i.test(c.trim()))) {
    issues.push('Do not use "all of the above" or "none of the above" as a choice.');
  }
  const headings = new Set<string>();
  for (const s of e.steps) {
    const k = norm(s.heading);
    if (headings.has(k)) issues.push(`Each step needs its own heading; "${s.heading.trim()}" is used twice.`);
    headings.add(k);
  }
  if (e.template === "compare") {
    if (!e.compare.left.trim() || !e.compare.right.trim()) issues.push('template "compare" needs compare.left and compare.right: the two things compared.');
    if (e.compare.rows.length < 3) issues.push('template "compare" needs at least 3 compare.rows, one aspect each.');
  }
  if (e.template === "timeline" && e.timeline.length < 3) issues.push('template "timeline" needs at least 3 timeline events, in time order.');
  if (e.template === "order") {
    if (e.order.items.length < 3) issues.push('template "order" needs at least 3 order.items, listed in the correct order.');
    if (!e.order.prompt.trim()) issues.push('template "order" needs order.prompt, e.g. "Put the steps in order".');
    if (new Set(e.order.items.map(norm)).size !== e.order.items.length) issues.push("order.items must all be different.");
  }
  if (e.diagram.trim() && /<\s*script|javascript:|https?:\/\//i.test(e.diagram)) {
    issues.push("The diagram must be plain Mermaid with no links or script. Use \"\" for no diagram.");
  }
  return issues;
}

/** Trims fields and drops empty optional entries, so the UI and the saved page never show blank rows. */
export function tidyExplainer(e: Explainer): Explainer {
  const template: ExplainerTemplate = (TEMPLATES as readonly string[]).includes(e.template) ? e.template : "steps";
  return {
    template,
    title: e.title.trim(),
    answer: e.answer.trim(),
    steps: e.steps.map((s) => ({ heading: s.heading.trim(), body: s.body.trim() })).filter((s) => s.heading && s.body),
    terms: e.terms.map((t) => ({ term: t.term.trim(), meaning: t.meaning.trim() })).filter((t) => t.term && t.meaning),
    diagram: stripFence(e.diagram),
    check: {
      question: e.check.question.trim(),
      choices: e.check.choices.map((c) => c.trim()),
      answer_index: e.check.answer_index,
      why: e.check.why.trim(),
    },
    deeper: e.deeper.map((d) => d.trim()).filter(Boolean),
    // Only the chosen template's block is kept: a stray half-filled block never shows.
    compare: template === "compare"
      ? { left: e.compare.left.trim(), right: e.compare.right.trim(), rows: e.compare.rows.map((r) => ({ aspect: r.aspect.trim(), left: r.left.trim(), right: r.right.trim() })) }
      : { left: "", right: "", rows: [] },
    timeline: template === "timeline" ? e.timeline.map((t) => ({ when: t.when.trim(), what: t.what.trim() })) : [],
    order: template === "order" ? { prompt: e.order.prompt.trim(), items: e.order.items.map((i) => i.trim()) } : { prompt: "", items: [] },
  };
}

// A model often wraps the diagram in a ```mermaid fence even when told not to.
function stripFence(code: string): string {
  const t = code.trim();
  const m = /^```(?:mermaid)?\s*\n([\s\S]*?)\n?```$/i.exec(t);
  return (m ? m[1] : t).trim();
}

/** One checkable statement in an explainer, with where it came from. */
export interface Claim { id: number; where: string; text: string }

/**
 * Every statement a learner will read, numbered, for the self-check (check.ts). Sentences are split on
 * . ! ? followed by a space and a capital or digit, which keeps "e.g. the" and "3.14" whole. The check
 * question is one claim: its question with the keyed choice ("Q? -> A"), so a wrong key is caught as a
 * false statement.
 */
export function claimsOf(e: Explainer): Claim[] {
  const out: Claim[] = [];
  const add = (where: string, text: string) => {
    for (const s of splitSentences(text)) out.push({ id: out.length + 1, where, text: s });
  };
  add("answer", e.answer);
  e.steps.forEach((s, i) => add(`step ${i + 1}`, s.body));
  e.terms.forEach((t) => add(`term "${t.term}"`, `${t.term}: ${t.meaning}`));
  e.compare.rows.forEach((r) => {
    out.push({ id: out.length + 1, where: `compare "${r.aspect}"`, text: `${e.compare.left}, ${r.aspect}: ${r.left}` });
    out.push({ id: out.length + 1, where: `compare "${r.aspect}"`, text: `${e.compare.right}, ${r.aspect}: ${r.right}` });
  });
  e.timeline.forEach((t) => out.push({ id: out.length + 1, where: "timeline", text: `${t.when}: ${t.what}` }));
  if (e.order.items.length) out.push({ id: out.length + 1, where: "order", text: `The correct order is: ${e.order.items.join(" -> ")}` });
  const keyed = e.check.choices[e.check.answer_index] ?? "";
  out.push({ id: out.length + 1, where: "check", text: `${e.check.question} -> ${keyed}` });
  add("check explanation", e.check.why);
  return out;
}

export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * The order activity's starting shuffle: deterministic from the items (the same explainer always starts the
 * same way, in the app and on a saved page), and never already in the correct order.
 */
export function shuffledOrder(items: string[]): number[] {
  const n = items.length;
  const idx = Array.from({ length: n }, (_, i) => i);
  if (n < 2) return idx;
  let seed = 0;
  for (const ch of items.join("|")) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  if (idx.every((v, i) => v === i)) [idx[0], idx[1]] = [idx[1], idx[0]];
  return idx;
}
