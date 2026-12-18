// The self-check behind every Ask answer.
//
// Why it exists: on 2026-12-17, recording the OpenEdu demo on Claude Sonnet 5.5, the tutor's first answer
// to "how does Cas9 find where to cut?" said the PAM is recognized by base pairing with the guide RNA. It
// is not: the Cas9 protein itself reads the PAM; base pairing is the guide-to-target step after it. A fresh
// chat with the same model got it right. A second read in a fresh context, aimed at the claims one at a
// time, catches that class of error without a bigger model. The course builder already has this for lessons
// (content-review.ts); chat replies and one-off answers had nothing.
//
// Shape (same as content-review: the model judges, code acts):
//   1. claimsOf() numbers every sentence the learner will read.
//   2. The checker returns a verdict per claim: ok, false (with a correction) or unsure.
//   3. decideCheck(): any `false` → rewrite once, naming each false sentence and its correction.
//      The rewrite is checked again; still-false sentences are shown to the learner as disputed.
// Pure: prompt builders and the decision. ask.ts runs the calls.

import type { Claim, Explainer } from "./explainer";

export type ClaimVerdict = "ok" | "false" | "unsure";

export interface RawClaimVerdict { id?: number; verdict?: string; correction?: string }
export interface CheckReply { verdicts?: RawClaimVerdict[] }

export interface ClaimFinding { id: number; text: string; verdict: Exclude<ClaimVerdict, "ok">; correction: string }

export const CHECK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array", minItems: 1, maxItems: 60,
      items: {
        type: "object", additionalProperties: false, required: ["id", "verdict", "correction"],
        properties: {
          id: { type: "integer", minimum: 1 },
          verdict: { type: "string", enum: ["ok", "false", "unsure"] },
          correction: { type: "string", maxLength: 300 },
        },
      },
    },
  },
} as const;

/**
 * The checker's prompt. It gets the question and the numbered claims only: no draft-writing instructions,
 * no persona, no chat history. A fresh context is the point (the Cas9 error did not survive one).
 */
export function checkPrompt(question: string, claims: Claim[]): string {
  const lines = claims.map((c) => `${c.id}. ${c.text}`).join("\n");
  return `A student asked: "${question}"

Another tutor wrote the statements below to answer it. Check each one on its own as a careful expert would.

- "false": the statement is factually wrong, or names the wrong mechanism, cause, person, date or number. Put the true version in "correction", in one sentence.
- "unsure": you cannot tell whether it is true. Leave "correction" empty.
- "ok": it is true, or it is a simplification an expert would accept for a beginner. Leave "correction" empty.

A line written "question -> answer" is a quiz question with the answer marked correct. Mark it "false" if that answer is not the correct one, and say which is.
Judge only facts. Do not mark style, length or missing detail.

Statements:
${lines}

Return one verdict for every statement number.`;
}

/** The checker's verdicts as findings: unknown ids dropped, the first verdict per id kept, ok left out. */
export function findingsFrom(reply: CheckReply, claims: Claim[]): ClaimFinding[] {
  const byId = new Map(claims.map((c) => [c.id, c]));
  const seen = new Set<number>();
  const out: ClaimFinding[] = [];
  for (const v of reply.verdicts ?? []) {
    if (typeof v.id !== "number" || seen.has(v.id)) continue;
    const claim = byId.get(v.id);
    if (!claim) continue;
    seen.add(v.id);
    const verdict = v.verdict === "false" || v.verdict === "unsure" ? v.verdict : null;
    if (!verdict) continue;
    // A "false" with no correction is not actionable; treat it as unsure rather than rewrite blind.
    const correction = (v.correction ?? "").trim();
    out.push({ id: v.id, text: claim.text, verdict: verdict === "false" && !correction ? "unsure" : verdict, correction });
  }
  return out;
}

/** Checker validation for callLLMStructured: every claim needs a verdict. */
export function checkReplyIssues(reply: CheckReply, claims: Claim[]): string[] {
  const got = new Set((reply.verdicts ?? []).map((v) => v.id));
  const missing = claims.filter((c) => !got.has(c.id)).map((c) => c.id);
  return missing.length ? [`Give a verdict for every statement. Missing: ${missing.join(", ")}.`] : [];
}

export const falseOnes = (f: ClaimFinding[]) => f.filter((x) => x.verdict === "false");

/** The one rewrite prompt after a failed check: the original task plus each false sentence and its fix. */
export function rewritePrompt(draftPrompt: string, draft: Explainer, findings: ClaimFinding[]): string {
  const fixes = falseOnes(findings).map((f) => `- You wrote: "${f.text}"\n  That is wrong. True version: ${f.correction}`).join("\n");
  return `${draftPrompt}

Your previous answer had these errors:
${fixes}

Write the whole answer again with every error fixed. Keep what was right. Previous answer, for reference:
${JSON.stringify(draft)}`;
}

/**
 * What the learner is told about the check, from what happened:
 * - "checked": the check ran and found nothing false.
 * - "fixed": it found errors, the rewrite fixed them, and the second check found nothing false.
 * - "disputed": false statements remain after the one rewrite; the UI marks them.
 * - "unchecked": the check could not run (failed call, timeout, offline cloud reviewer).
 */
export type CheckStatus = "checked" | "fixed" | "disputed" | "unchecked";

export function checkLabel(status: CheckStatus): string {
  switch (status) {
    case "checked": return "Double-checked: a second read found no wrong statements.";
    case "fixed": return "Double-checked: a second read caught a mistake, and it was fixed.";
    case "disputed": return "Careful: a second read thinks the marked lines may be wrong. Check them in a trusted source.";
    case "unchecked": return "Not double-checked this time. The AI can be wrong.";
  }
}
