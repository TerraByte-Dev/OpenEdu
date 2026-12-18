// The `explain` tool's logic, pure: what the host's model sent in, checked by the same rules the desktop
// app's Ask uses (src/lib/ask/explainer.ts), and the result the host gets back.
//
// The host's model fills the typed fields; nothing it writes runs. A broken explainer comes back as a tool
// error that names each problem, so the host's model repairs it and calls again: the same repair loop
// callLLMStructured runs in the desktop app, driven by the host instead.

import {
  EXPLAINER_FIELD_GUIDE, EXPLAINER_SCHEMA, explainerIssues, tidyExplainer, type Explainer,
} from "../../src/lib/ask/explainer";

/** The blocks a template doesn't use: the host may leave them out, unlike the desktop app's strict schema. */
const OPTIONAL = ["terms", "diagram", "deeper", "compare", "timeline", "order", "slider", "groups", "worked", "quiz", "cards"] as const;

/** EXPLAINER_SCHEMA with only the fields every explainer needs marked required. */
export const HOST_INPUT_SCHEMA = {
  ...EXPLAINER_SCHEMA,
  required: EXPLAINER_SCHEMA.required.filter((k) => !(OPTIONAL as readonly string[]).includes(k)),
};

export const EXPLAIN_TOOL_DESCRIPTION = `Show a short interactive explainer for a learner's one-off question, instead of a long chat answer: the answer up front, steps revealed one at a time, a check question, and one hands-on activity drawn by the app. Use it when someone asks how or why something works, the difference between two things, how to solve a kind of problem, what belongs in which group, or wants to be quizzed or to memorise something.

Fill the fields (leave out blocks the chosen template doesn't use):
${EXPLAINER_FIELD_GUIDE}

Be exact about mechanisms: say which thing does what. If you are not sure of a fact, leave it out rather than guess. The app shows the learner that this answer was not double-checked.`;

/** Fills the blocks the host left out with their empty values, so the shared rules and drawer see a whole explainer. */
export function withDefaults(input: Partial<Explainer>): Explainer {
  return {
    template: input.template ?? "steps",
    title: input.title ?? "",
    answer: input.answer ?? "",
    steps: input.steps ?? [],
    terms: input.terms ?? [],
    diagram: input.diagram ?? "",
    check: input.check ?? { question: "", choices: [], answer_index: 0, why: "" },
    deeper: input.deeper ?? [],
    compare: input.compare ?? { left: "", right: "", rows: [] },
    timeline: input.timeline ?? [],
    order: input.order ?? { prompt: "", items: [] },
    slider: input.slider ?? { formula: "", result_label: "", result_unit: "", vars: [] },
    groups: input.groups ?? [],
    worked: input.worked ?? { problem: "", steps: [], answer: "" },
    quiz: input.quiz ?? [],
    cards: input.cards ?? [],
  };
}

export interface ExplainOk { ok: true; explainer: Explainer; summary: string }
export interface ExplainFix { ok: false; issues: string[] }

/** Check and tidy what the host's model sent. */
export function explain(input: Partial<Explainer>): ExplainOk | ExplainFix {
  const tidy = tidyExplainer(withDefaults(input));
  const issues = explainerIssues(tidy);
  if (tidy.steps.length < 2) issues.unshift("steps needs 2 to 5 steps, each with a heading and a body.");
  if (tidy.check.choices.length < 3) issues.unshift("check needs 3 or 4 choices.");
  if (issues.length) return { ok: false, issues };
  return { ok: true, explainer: tidy, summary: summaryFor(tidy) };
}

/**
 * What the host's model reads back. The learner sees the page; the model gets a short text so it can talk
 * about the explainer without repeating it.
 */
export function summaryFor(e: Explainer): string {
  const activity: Record<Explainer["template"], string> = {
    steps: "steps revealed one at a time",
    compare: `a side-by-side table of ${e.compare.left} and ${e.compare.right}`,
    timeline: "a timeline",
    order: "a put-in-order activity",
    slider: `sliders for ${e.slider.result_label}`,
    groups: "a sort-into-groups activity",
    worked: "a worked example to try step by step",
    match: "a match-the-words activity",
    quiz: `a ${e.quiz.length}-question quiz`,
    flashcards: `${e.cards.length} flashcards`,
  };
  return `Shown to the learner: "${e.title}", with ${activity[e.template]} and a check question. Don't repeat the explainer in chat; offer to go deeper on one of: ${e.deeper.join("; ") || "a related question"}.`;
}

export function fixMessage(issues: string[]): string {
  return `The explainer was not shown. Fix these and call explain again:\n- ${issues.join("\n- ")}`;
}
