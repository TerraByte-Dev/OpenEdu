import { describe, expect, it } from "vitest";
import { courseTopicFrom, routeFor } from "./route";

describe("routeFor", () => {
  it.each([
    "How does Cas9 know where to cut?",
    "why is the sky blue",
    "what's the difference between mitosis and meiosis",
    "explain photosynthesis",
    "mitosis vs meiosis?",
    "the steps my teacher uses for long division in fourth grade math",
    "Quiz me on the planets",
    "flashcards for the French days of the week",
    "help me memorize the times tables",
  ])("answers %s now", (q) => expect(routeFor(q)).toBe("ask"));
  it.each([
    "Spanish",
    "organic chemistry",
    "I want to learn python",
    "teach me guitar chords",
    "intro to statistics",
    "",
  ])("offers a course for %s", (q) => expect(routeFor(q)).toBe("course"));
});

describe("courseTopicFrom", () => {
  it("prefers the explainer title and trims a question", () => {
    expect(courseTopicFrom("how does cas9 work?", "CRISPR-Cas9")).toBe("CRISPR-Cas9");
    expect(courseTopicFrom("how does cas9 work?")).toBe("how does cas9 work");
  });
});
