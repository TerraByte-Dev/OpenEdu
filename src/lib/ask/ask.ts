// Ask's orchestration: safety gate → draft → self-check → at most one rewrite → second check.
// Model calls go through an injected `structured` function (callLLMStructured in the app), so the tests
// in ask.test.ts run this exact path with a scripted model.

import { CHILD_SAFETY_RULES, disclosureReply, isHarmTopicQuestion, isSafetyDisclosure } from "../child-safety";
import { gradeBand, readingLevelLayer, type Grade } from "../grade";
import { MATH_FORMATTING_RULES } from "../formatting";
import type { StructuredOpts } from "../llm";
import type { ModelTier } from "../../types";
import { EXPLAINER_FIELD_GUIDE, EXPLAINER_SCHEMA, claimsOf, explainerIssues, tidyExplainer, type Explainer } from "./explainer";
import {
  CHECK_SCHEMA, checkPrompt, checkReplyIssues, falseOnes, findingsFrom, rewritePrompt,
  type CheckReply, type CheckStatus, type ClaimFinding,
} from "./check";

type Messages = Array<{ role: string; content: string }>;
export type StructuredFn = <T>(messages: Messages, opts: StructuredOpts<T>) => Promise<T>;

export interface AskDeps {
  /** Writes the answer (the chat model). */
  write: StructuredFn;
  /** Checks it in a fresh context. The same model by default; a Checking model if one is set. null = no check. */
  check: StructuredFn | null;
  tier?: ModelTier;
  signal?: AbortSignal;
  onStage?: (stage: AskStage) => void;
}

export type AskStage = "writing" | "checking" | "fixing" | "rechecking";

export type AskResult =
  | { kind: "explainer"; explainer: Explainer; status: CheckStatus; disputed: ClaimFinding[] }
  /** A safety disclosure: fixed words, no model call (child-safety.ts). The UI shows SafetyNotice above it. */
  | { kind: "safety"; reply: string };

export function draftPrompt(question: string, grade: Grade | null): string {
  const level = readingLevelLayer(grade);
  return `A learner asked: "${question.trim()}"

Answer it as a short interactive explainer, not a course. Fill the fields:
${EXPLAINER_FIELD_GUIDE}

Be exact about mechanisms: say which thing does what. If you are not sure of a fact, leave it out rather than guess.${level ? `\n\n${level}` : ""}${grade !== null ? `\n\n${CHILD_SAFETY_RULES}` : ""}

${MATH_FORMATTING_RULES}`;
}

export async function answerQuestion(question: string, grade: Grade | null, deps: AskDeps): Promise<AskResult> {
  // Same rule as the chat (TutorEngine): a disclosure gets the fixed reply and no model call, unless it is
  // a question about someone else ("why did romeo commit suicide?"), which is schoolwork.
  if (isSafetyDisclosure(question, grade) && !isHarmTopicQuestion(question)) {
    return { kind: "safety", reply: disclosureReply(gradeBand(grade)) };
  }

  const prompt = draftPrompt(question, grade);
  const write = (content: string) =>
    deps.write<Explainer>([{ role: "user", content }], {
      schema: EXPLAINER_SCHEMA, toolName: "emit_explainer", tier: deps.tier, signal: deps.signal,
      validate: explainerIssues, temperature: 0.3,
    }).then(tidyExplainer);

  deps.onStage?.("writing");
  let explainer = await write(prompt);
  if (!deps.check) return { kind: "explainer", explainer, status: "unchecked", disputed: [] };

  const runCheck = async (e: Explainer): Promise<ClaimFinding[] | null> => {
    const claims = claimsOf(e);
    try {
      const reply = await deps.check!<CheckReply>([{ role: "user", content: checkPrompt(question, claims) }], {
        schema: CHECK_SCHEMA, toolName: "emit_claim_verdicts", tier: deps.tier, signal: deps.signal,
        validate: (r) => checkReplyIssues(r, claims), temperature: 0,
      });
      return findingsFrom(reply, claims);
    } catch (err) {
      if (deps.signal?.aborted) throw err;
      return null; // a failed check never costs the learner the answer; it is labelled unchecked
    }
  };

  deps.onStage?.("checking");
  const first = await runCheck(explainer);
  if (first === null) return { kind: "explainer", explainer, status: "unchecked", disputed: [] };
  if (falseOnes(first).length === 0) return { kind: "explainer", explainer, status: "checked", disputed: [] };

  deps.onStage?.("fixing");
  let rewritten: Explainer;
  try {
    rewritten = await write(rewritePrompt(prompt, explainer, first));
  } catch (err) {
    if (deps.signal?.aborted) throw err;
    return { kind: "explainer", explainer, status: "disputed", disputed: falseOnes(first) };
  }
  explainer = rewritten;

  deps.onStage?.("rechecking");
  const second = await runCheck(explainer);
  if (second === null) return { kind: "explainer", explainer, status: "unchecked", disputed: [] };
  const left = falseOnes(second);
  return left.length
    ? { kind: "explainer", explainer, status: "disputed", disputed: left }
    : { kind: "explainer", explainer, status: "fixed", disputed: [] };
}
