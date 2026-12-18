// The self-check for a tutor's chat reply: the place the 2026-12-17 Cas9 error actually happened.
//
// Ask (ask.ts) checks before the learner sees anything and rewrites once. A chat reply streams, so it is
// already on screen when a check could run; rewriting it under the learner would be worse than the error.
// So a reply is checked after it lands, in the background, in a fresh context (check.ts's checkPrompt: the
// question and the numbered statements, no persona, no history), and a statement the checker calls false
// gets a note under the reply with the correction. Nothing is rewritten and nothing is saved: the note
// lives in memory for the session, like the dictionary card.
//
// What is checked: the reply's declarative sentences only. Questions back to the learner, encouragement,
// instructions ("Try the next one") and very short lines carry no facts to check, and the Socratic modes
// are mostly those, so a reply with fewer than MIN_CLAIMS statements is not checked at all.
// Pure. ChatTab runs the call.

import type { Claim } from "./explainer";
import { splitSentences } from "./explainer";
import { CHECK_SCHEMA, checkPrompt, checkReplyIssues, findingsFrom, falseOnes, type CheckReply, type ClaimFinding } from "./check";
import type { StructuredFn } from "./ask";
import type { ModelTier } from "../../types";

/** Fewer factual statements than this and the reply is not worth a second model call. */
export const MIN_CLAIMS = 2;
/** The checker sees at most this many statements: a long reply's first ones, where the answer usually is. */
export const MAX_CLAIMS = 20;
/** Under this many words a sentence is a reaction ("Great question!"), not a claim. */
const MIN_WORDS = 5;

// Openers that make a sentence an instruction, an invitation or a reaction rather than a statement of fact.
const NOT_A_CLAIM = /^(try|let's|lets|let us|now|next|first,? (try|think)|think|imagine|remember|can you|could you|what|why|how|which|who|where|when|do you|does|did|is it|are you|great|nice|good|well done|exactly|yes|no|okay|ok|sure|awesome|you('re| are) (right|close|on the right track)|tell me|take a|give it a|go ahead|feel free|keep|ready|want to|would you|shall we|here's a (hint|question))\b/i;

/** Markdown reduced to sentences a checker can read: code, math, links, tables and markup taken out. */
export function plainReplyText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")          // fenced code and Mermaid: not prose
    .replace(/\$\$[\s\S]*?\$\$/g, " ")        // display math
    .replace(/`[^`]*`/g, (m) => m.slice(1, -1))
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")    // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")  // links keep their words
    .replace(/^\s*\|.*\|\s*$/gm, " ")         // table rows
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")       // heading marks
    .replace(/^\s*>\s?/gm, "")                // quotes
    .replace(/^\s*([-*+]|\d+[.)])\s+(.*)$/gm, (_m, _b, rest: string) => (/[.!?]$/.test(rest.trim()) ? rest : `${rest}.`))
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([^*_~]+?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** The reply's factual statements, numbered for the checker. */
export function replyClaims(reply: string): Claim[] {
  const out: Claim[] = [];
  for (const s of splitSentences(plainReplyText(reply))) {
    if (out.length >= MAX_CLAIMS) break;
    if (/\?["')]*$/.test(s)) continue;
    if (s.split(/\s+/).length < MIN_WORDS) continue;
    if (NOT_A_CLAIM.test(s.replace(/^["'(]+/, ""))) continue;
    out.push({ id: out.length + 1, where: "reply", text: s });
  }
  return out;
}

export interface ReplyCheckInput {
  reply: string;
  /** The turn ended cleanly: not stopped, stalled or cut off at the length limit. */
  complete: boolean;
  /** A safety disclosure turn, a fixed reply, or a card handed back: never sent to a second model. */
  sensitive: boolean;
}

/** Whether a reply gets a background check, and which statements go to it. null = no check. */
export function replyCheckPlan(input: ReplyCheckInput): Claim[] | null {
  if (!input.complete || input.sensitive) return null;
  const claims = replyClaims(input.reply);
  return claims.length >= MIN_CLAIMS ? claims : null;
}

/** What the note under a reply shows. Only false statements with a correction are shown. */
export interface ReplyCheckNote { findings: ClaimFinding[] }

export const REPLY_CHECK_TITLE = "A second read thinks this may be wrong";
export const REPLY_CHECK_FOOT = "The AI can be wrong either way. Check it in a trusted source, or ask your tutor about it.";

/**
 * Run the check. Returns null when nothing was found false, when the check could not run, or when it was
 * stopped: a failed check says nothing rather than a vague warning under every reply.
 */
export async function checkReply(
  question: string,
  claims: Claim[],
  check: StructuredFn,
  signal?: AbortSignal,
  tier?: ModelTier,
): Promise<ReplyCheckNote | null> {
  try {
    const reply = await check<CheckReply>(
      [{ role: "user", content: checkPrompt(question, claims) }],
      {
        schema: CHECK_SCHEMA, toolName: "emit_claim_verdicts", tier, signal, temperature: 0,
        validate: (r) => checkReplyIssues(r, claims),
      },
    );
    if (signal?.aborted) return null;
    const wrong = falseOnes(findingsFrom(reply, claims));
    return wrong.length ? { findings: wrong } : null;
  } catch {
    return null;
  }
}

/** The question the reply answers, as the checker should read it: the learner's last words, trimmed. */
export function checkQuestionFrom(userText: string): string {
  const t = userText.replace(/\s+/g, " ").trim();
  return t.length > 400 ? `${t.slice(0, 397)}...` : t;
}
