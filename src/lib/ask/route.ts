// One box on Home: "Ask anything, or name something to learn." Code, not a model, decides whether the
// words read as a one-off question (answer it now, as an Explainer) or a subject (offer a course). The
// learner always gets the other button too, so a wrong guess costs one click, never a wasted build.
// Pure and tested.

export type AskRoute = "ask" | "course";

const QUESTION_LEAD = /^(?:what|what's|whats|why|how|when|where|who|whom|whose|which|is|are|was|were|do|does|did|can|could|should|would|will|if|explain|describe|compare|define|tell me (?:why|how|what|about)|whats the difference|what is the difference|difference between)\b/i;
const COURSE_LEAD = /^(?:(?:i (?:want|would like|wanna|need) to )?(?:learn|study|master|get good at|understand)|teach me|a course (?:on|in|about)|course (?:on|in|about)|lessons? (?:on|in|about)|intro(?:duction)? to|basics of|fundamentals of)\b/i;

// "Quiz me on the planets", "flashcards for French days": a quick quiz or a deck, answered now.
const DRILL_LEAD = /^(?:quiz me|test me|drill me|help me (?:memori[sz]e|remember)|(?:make|give) me (?:some |a )?(?:flash ?cards|quiz)|flash ?cards (?:for|on|of))\b/i;

export function routeFor(text: string): AskRoute {
  const t = text.trim().replace(/\s+/g, " ");
  if (!t) return "course";
  if (DRILL_LEAD.test(t)) return "ask";
  if (COURSE_LEAD.test(t)) return "course";
  if (t.endsWith("?")) return "ask";
  if (QUESTION_LEAD.test(t)) return "ask";
  // A bare subject ("organic chemistry", "Spanish verbs") is a course; a long sentence that isn't phrased
  // as one is usually a question typed without a question mark.
  return t.split(" ").length >= 7 ? "ask" : "course";
}

/** The topic to hand the course builder when a learner turns a question into a course. */
export function courseTopicFrom(question: string, explainerTitle?: string): string {
  const title = explainerTitle?.trim();
  if (title) return title;
  return question.trim().replace(/[?!.]+$/, "").slice(0, 80);
}
