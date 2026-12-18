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

import { evaluate, formulaNames, parseFormula, type Ast } from "./formula";

export interface ExplainerStep { heading: string; body: string }
export interface ExplainerTerm { term: string; meaning: string }
export interface ExplainerCheck { question: string; choices: string[]; answer_index: number; why: string }
export interface CompareRow { aspect: string; left: string; right: string }
export interface ExplainerCompare { left: string; right: string; rows: CompareRow[] }
export interface TimelineEvent { when: string; what: string }
export interface ExplainerOrder { prompt: string; items: string[] }
export interface SliderVar { name: string; label: string; unit: string; min: number; max: number; step: number; value: number }
export interface ExplainerSlider { formula: string; result_label: string; result_unit: string; vars: SliderVar[] }
export interface ExplainerGroup { name: string; items: string[] }
export interface WorkedStep { prompt: string; work: string }
export interface ExplainerWorked { problem: string; steps: WorkedStep[]; answer: string }
export interface ExplainerCard { front: string; back: string }

/**
 * The page's main interactive, picked by the model to fit the question (the template library):
 * - steps: a process or mechanism, revealed one step at a time ("how does Cas9 find where to cut?")
 * - compare: two things side by side, one aspect per row ("mitosis vs meiosis")
 * - timeline: events in time order ("what led to the French Revolution?")
 * - order: the learner puts the steps in order themselves, then checks ("what are the steps of long division?")
 * - slider: a formula with variables the learner drags, evaluated by code (formula.ts), never by the model
 *   ("how does stopping distance change with speed?")
 * - groups: the learner sorts items into 2 to 4 groups, then checks ("which animals are mammals?")
 * - worked: one worked example; each step asks "what's next?" before it is shown ("how do I solve 2x + 3 = 11?")
 * - match: the learner pairs each word with its meaning, from the terms block ("what do the parts of a cell do?")
 * - quiz: a quick round of 3 to 5 questions, scored at the end ("quiz me on the planets")
 * - flashcards: cards to flip and sort into "got it" and "again" until all are known ("help me learn the
 *   French days of the week")
 * Every template keeps the short answer, the steps, the terms and the check question; the template adds its
 * own block. Unused blocks stay empty, so the schema has no unions (small models and the schema subset
 * llm.ts supports both stay happy).
 */
export const TEMPLATES = ["steps", "compare", "timeline", "order", "slider", "groups", "worked", "match", "quiz", "flashcards"] as const;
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
  slider: ExplainerSlider;
  groups: ExplainerGroup[];
  worked: ExplainerWorked;
  /** Template "quiz": the round's questions, each shaped like the check question. */
  quiz: ExplainerCheck[];
  /** Template "flashcards": front (a prompt, word or question) and back (the answer). */
  cards: ExplainerCard[];
}

/**
 * What each field holds, as the model is told it: the Ask draft prompt (ask.ts) and the in-host app's tool
 * description (host-app/) both use this text, so the two never drift.
 */
export const EXPLAINER_FIELD_GUIDE = `- template: the interactive that fits this question best:
  "steps" for how something works or happens (a mechanism or process),
  "compare" for two things side by side ("X vs Y", "difference between"),
  "timeline" for events in time order (history, a life, a sequence of discoveries),
  "order" for a procedure the learner should be able to do themselves (they will put the steps in order),
  "slider" when the answer is a formula and seeing a quantity change teaches it (speed and distance, compound interest, area),
  "groups" when the point is which things belong to which category (mammals vs reptiles, prime vs composite),
  "worked" for "how do I solve ..." questions: one worked example the learner tries step by step,
  "match" when the point is vocabulary: the learner pairs words with their meanings (uses terms),
  "quiz" when the learner asks to be quizzed or tested on something,
  "flashcards" when the learner wants to memorise a set of facts, words or translations.
- title: a short name for what this explains.
- answer: the direct answer in 1 to 3 sentences. Lead with it; no warm-up.
- steps: 2 to 5 steps that walk through how or why, in order. Each step one idea. A beginner should be able to follow them one at a time.
- terms: up to 4 words the answer uses that a beginner might not know, each with a plain meaning. [] if none. For template "match": 3 to 6 terms, each meaning clearly fitting only its own term.
- diagram: Mermaid source for ONE small flowchart (graph TD or graph LR, at most 8 nodes, short quoted labels) only when a picture of steps or parts really helps; otherwise "". No code fence.
- check: one multiple-choice question that tests the main idea (not a detail), 3 or 4 choices with one clearly correct, answer_index pointing at it (0 = first), and why that answer is right.
- deeper: up to 3 natural follow-up questions this learner might ask next.
- compare: only for template "compare": left and right name the two things, and 3 to 7 rows, one aspect each. Otherwise left "", right "", rows [].
- timeline: only for template "timeline": 3 to 8 events in time order, each with when and what. Otherwise [].
- order: only for template "order": prompt (e.g. "Put the steps in order") and 3 to 7 items IN THE CORRECT ORDER (the app shuffles them). Otherwise prompt "" and items [].
- slider: only for template "slider": formula in plain arithmetic using the variable names (+ - * / ^, parentheses, sqrt, sin, cos, tan, log, ln, exp, pi), e.g. "0.5 * m * v^2"; result_label and result_unit say what it gives; 1 to 3 vars, each with a short one-word name used in the formula, a label, a unit, min, max, step and a starting value. Otherwise formula "", labels "", vars [].
- groups: only for template "groups": 2 to 4 groups, each a name and its items (4 or more items in all, each in exactly one group). Otherwise [].
- worked: only for template "worked": problem (a concrete example), 2 to 6 steps (prompt asks the learner what to do next, work shows that step done), and the final answer. Otherwise problem "", steps [], answer "".
- quiz: only for template "quiz": 3 to 5 questions shaped like check (question, 3 or 4 choices, answer_index, why), each on a different point. Otherwise [].
- cards: only for template "flashcards": 4 to 10 cards, each a short front (a word, prompt or question) and its back (the answer). Otherwise [].`;

const CHECK_SCHEMA = {
  type: "object", additionalProperties: false, required: ["question", "choices", "answer_index", "why"],
  properties: {
    question: { type: "string", minLength: 8, maxLength: 240 },
    choices: { type: "array", minItems: 3, maxItems: 4, items: { type: "string", minLength: 1, maxLength: 160 } },
    answer_index: { type: "integer", minimum: 0, maximum: 3 },
    why: { type: "string", minLength: 10, maxLength: 400 },
  },
} as const;

export const EXPLAINER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["template", "title", "answer", "steps", "terms", "diagram", "check", "deeper", "compare", "timeline", "order", "slider", "groups", "worked", "quiz", "cards"],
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
      type: "array", minItems: 0, maxItems: 6,
      items: {
        type: "object", additionalProperties: false, required: ["term", "meaning"],
        properties: {
          term: { type: "string", minLength: 1, maxLength: 50 },
          meaning: { type: "string", minLength: 5, maxLength: 240 },
        },
      },
    },
    diagram: { type: "string", maxLength: 1200 },
    check: CHECK_SCHEMA,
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
    slider: {
      type: "object", additionalProperties: false, required: ["formula", "result_label", "result_unit", "vars"],
      properties: {
        formula: { type: "string", maxLength: 160 },
        result_label: { type: "string", maxLength: 60 },
        result_unit: { type: "string", maxLength: 20 },
        vars: {
          type: "array", minItems: 0, maxItems: 3,
          items: {
            type: "object", additionalProperties: false, required: ["name", "label", "unit", "min", "max", "step", "value"],
            properties: {
              name: { type: "string", minLength: 1, maxLength: 20 },
              label: { type: "string", minLength: 1, maxLength: 60 },
              unit: { type: "string", maxLength: 20 },
              min: { type: "number" }, max: { type: "number" }, step: { type: "number" }, value: { type: "number" },
            },
          },
        },
      },
    },
    groups: {
      type: "array", minItems: 0, maxItems: 4,
      items: {
        type: "object", additionalProperties: false, required: ["name", "items"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 50 },
          items: { type: "array", minItems: 1, maxItems: 5, items: { type: "string", minLength: 1, maxLength: 80 } },
        },
      },
    },
    worked: {
      type: "object", additionalProperties: false, required: ["problem", "steps", "answer"],
      properties: {
        problem: { type: "string", maxLength: 240 },
        steps: {
          type: "array", minItems: 0, maxItems: 6,
          items: {
            type: "object", additionalProperties: false, required: ["prompt", "work"],
            properties: { prompt: { type: "string", minLength: 3, maxLength: 160 }, work: { type: "string", minLength: 1, maxLength: 300 } },
          },
        },
        answer: { type: "string", maxLength: 160 },
      },
    },
    quiz: { type: "array", minItems: 0, maxItems: 5, items: CHECK_SCHEMA },
    cards: {
      type: "array", minItems: 0, maxItems: 10,
      items: {
        type: "object", additionalProperties: false, required: ["front", "back"],
        properties: { front: { type: "string", minLength: 1, maxLength: 120 }, back: { type: "string", minLength: 1, maxLength: 240 } },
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
  const issues: string[] = checkIssues(e.check, "check");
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
  if (e.template === "slider") issues.push(...sliderIssues(e.slider));
  if (e.template === "groups") {
    if (e.groups.length < 2) issues.push('template "groups" needs 2 to 4 groups, each with its items.');
    const all = e.groups.flatMap((g) => g.items.map(norm));
    if (new Set(all).size !== all.length) issues.push("Each item may be in only one group.");
    if (all.length < 4) issues.push('template "groups" needs at least 4 items in all.');
  }
  if (e.template === "worked") {
    if (!e.worked.problem.trim()) issues.push('template "worked" needs worked.problem: the example to solve.');
    if (e.worked.steps.length < 2) issues.push('template "worked" needs 2 to 6 worked.steps, each a prompt ("What do we do first?") and the work.');
    if (!e.worked.answer.trim()) issues.push('template "worked" needs worked.answer.');
  }
  if (e.template === "match") {
    if (e.terms.length < 3) issues.push('template "match" needs 3 to 6 terms, each with its meaning.');
    if (new Set(e.terms.map((t) => norm(t.term))).size !== e.terms.length) issues.push("Each term must be different.");
    if (new Set(e.terms.map((t) => norm(t.meaning))).size !== e.terms.length) issues.push("Each term needs its own meaning.");
  }
  if (e.template === "quiz") {
    if (e.quiz.length < 3) issues.push('template "quiz" needs 3 to 5 quiz questions, each with choices, answer_index and why.');
    e.quiz.forEach((q, i) => issues.push(...checkIssues(q, `quiz[${i}]`)));
    if (new Set(e.quiz.map((q) => norm(q.question))).size !== e.quiz.length) issues.push("Each quiz question must be different.");
  }
  if (e.template === "flashcards") {
    if (e.cards.length < 4) issues.push('template "flashcards" needs 4 to 10 cards, each a front and a back.');
    if (new Set(e.cards.map((c) => norm(c.front))).size !== e.cards.length) issues.push("Each card needs its own front.");
  }
  if (e.diagram.trim() && /<\s*script|javascript:|https?:\/\//i.test(e.diagram)) {
    issues.push("The diagram must be plain Mermaid with no links or script. Use \"\" for no diagram.");
  }
  return issues;
}

/** The rules for one multiple-choice question (the check question, or one of a quiz's). */
function checkIssues(q: ExplainerCheck, where: string): string[] {
  const issues: string[] = [];
  const { choices, answer_index } = q;
  if (!Number.isInteger(answer_index) || answer_index < 0 || answer_index >= choices.length) {
    issues.push(`${where}.answer_index must point at one of the ${choices.length} choices (0 to ${choices.length - 1}).`);
  }
  const seen = new Set<string>();
  for (const c of choices) {
    const k = norm(c);
    if (seen.has(k)) issues.push(`${where}.choices must all be different; "${c.trim()}" appears twice.`);
    seen.add(k);
  }
  if (choices.some((c) => /^(all|none) of the above$/i.test(c.trim()))) {
    issues.push(`${where}: do not use "all of the above" or "none of the above" as a choice.`);
  }
  return issues;
}

const tidyCheck = (q: ExplainerCheck): ExplainerCheck =>
  ({ question: q.question.trim(), choices: q.choices.map((c) => c.trim()), answer_index: q.answer_index, why: q.why.trim() });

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
    check: tidyCheck(e.check),
    deeper: e.deeper.map((d) => d.trim()).filter(Boolean),
    // Only the chosen template's block is kept: a stray half-filled block never shows.
    compare: template === "compare"
      ? { left: e.compare.left.trim(), right: e.compare.right.trim(), rows: e.compare.rows.map((r) => ({ aspect: r.aspect.trim(), left: r.left.trim(), right: r.right.trim() })) }
      : { left: "", right: "", rows: [] },
    timeline: template === "timeline" ? e.timeline.map((t) => ({ when: t.when.trim(), what: t.what.trim() })) : [],
    order: template === "order" ? { prompt: e.order.prompt.trim(), items: e.order.items.map((i) => i.trim()) } : { prompt: "", items: [] },
    slider: template === "slider"
      ? { formula: e.slider.formula.trim(), result_label: e.slider.result_label.trim(), result_unit: e.slider.result_unit.trim(),
          vars: e.slider.vars.map((v) => ({ ...v, name: v.name.trim(), label: v.label.trim(), unit: v.unit.trim(), value: clamp(v.value, v.min, v.max) })) }
      : { formula: "", result_label: "", result_unit: "", vars: [] },
    groups: template === "groups" ? e.groups.map((g) => ({ name: g.name.trim(), items: g.items.map((i) => i.trim()) })) : [],
    worked: template === "worked"
      ? { problem: e.worked.problem.trim(), steps: e.worked.steps.map((w) => ({ prompt: w.prompt.trim(), work: w.work.trim() })), answer: e.worked.answer.trim() }
      : { problem: "", steps: [], answer: "" },
    quiz: template === "quiz" ? e.quiz.map(tidyCheck) : [],
    cards: template === "flashcards" ? e.cards.map((c) => ({ front: c.front.trim(), back: c.back.trim() })).filter((c) => c.front && c.back) : [],
  };
}

const clamp = (x: number, lo: number, hi: number) => (Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : lo);

/** Slider rules: the formula parses, uses only its variables, and gives a number across each slider's range. */
export function sliderIssues(sl: ExplainerSlider): string[] {
  const issues: string[] = [];
  if (sl.vars.length < 1) issues.push('template "slider" needs 1 to 3 slider.vars.');
  if (!sl.result_label.trim()) issues.push('template "slider" needs slider.result_label: what the formula gives.');
  const names = sl.vars.map((v) => v.name.trim());
  for (const v of sl.vars) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(v.name.trim())) issues.push(`slider variable "${v.name}" must be one word of letters and digits, like v or mass.`);
    if (!(Number.isFinite(v.min) && Number.isFinite(v.max) && v.min < v.max)) issues.push(`slider variable "${v.name}" needs min below max.`);
    else if (!(v.step > 0 && v.step <= v.max - v.min)) issues.push(`slider variable "${v.name}" needs a step above 0 and no bigger than max - min.`);
  }
  if (new Set(names).size !== names.length) issues.push("Each slider variable needs its own name.");
  let ast: Ast;
  try { ast = parseFormula(sl.formula); } catch (err) {
    issues.push(`slider.formula can't be read: ${(err as Error).message}. Use numbers, the variable names, + - * / ^, parentheses and sqrt, abs, sin, cos, tan, log, ln, exp.`);
    return issues;
  }
  const unknown = [...formulaNames(ast)].filter((n) => !names.includes(n));
  if (unknown.length) issues.push(`slider.formula uses ${unknown.join(", ")}, which no slider variable is named. Name a variable for each, or write the number.`);
  if (issues.length) return issues;
  // Every corner of the ranges must give a finite number, so no position of the sliders shows "—".
  const corners = sl.vars.reduce<Record<string, number>[]>((acc, v) => acc.flatMap((env) => [{ ...env, [v.name]: v.min }, { ...env, [v.name]: v.max }, { ...env, [v.name]: v.value }]), [{}]);
  if (corners.some((env) => !Number.isFinite(evaluate(ast, env)))) issues.push("slider.formula gives no number somewhere in the slider ranges (a division by zero, or a square root of a negative). Change the ranges.");
  return issues;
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
  if (e.slider.formula) {
    const vars = e.slider.vars.map((v) => `${v.name} = ${v.label}${v.unit ? ` (${v.unit})` : ""}`).join("; ");
    out.push({ id: out.length + 1, where: "slider", text: `${e.slider.result_label}${e.slider.result_unit ? ` (${e.slider.result_unit})` : ""} = ${e.slider.formula}, where ${vars}` });
  }
  e.groups.forEach((g) => out.push({ id: out.length + 1, where: `group "${g.name}"`, text: `${g.name}: ${g.items.join(", ")}` }));
  if (e.worked.steps.length) {
    out.push({ id: out.length + 1, where: "worked example", text: `${e.worked.problem} Worked: ${e.worked.steps.map((w) => w.work).join(" ; ")} Answer: ${e.worked.answer}` });
  }
  e.quiz.forEach((q, i) => {
    out.push({ id: out.length + 1, where: `quiz ${i + 1}`, text: `${q.question} -> ${q.choices[q.answer_index] ?? ""}` });
    add(`quiz ${i + 1} explanation`, q.why);
  });
  e.cards.forEach((c) => out.push({ id: out.length + 1, where: "flashcard", text: `${c.front}: ${c.back}` }));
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
