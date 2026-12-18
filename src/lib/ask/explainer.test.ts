import { describe, expect, it } from "vitest";
import { claimsOf, explainerIssues, shuffledOrder, splitSentences, tidyExplainer, type Explainer } from "./explainer";
import { CAS9_WRONG, CELL_PARTS, PLANETS, FRENCH_DAYS } from "./fixtures";

const base: Explainer = CAS9_WRONG;

describe("explainerIssues", () => {
  it("accepts a well-formed steps explainer", () => {
    expect(explainerIssues(base)).toEqual([]);
  });
  it("rejects a key past the choices", () => {
    expect(explainerIssues({ ...base, check: { ...base.check, answer_index: 3 } })[0]).toMatch(/answer_index/);
  });
  it("rejects duplicate choices and all-of-the-above", () => {
    const dup = explainerIssues({ ...base, check: { ...base.check, choices: ["A", "a ", "All of the above"] } });
    expect(dup.join(" ")).toMatch(/twice/);
    expect(dup.join(" ")).toMatch(/all of the above/);
  });
  it("needs the chosen template's block filled", () => {
    expect(explainerIssues({ ...base, template: "compare" }).join(" ")).toMatch(/compare/);
    expect(explainerIssues({ ...base, template: "timeline" }).join(" ")).toMatch(/timeline/);
    expect(explainerIssues({ ...base, template: "order" }).join(" ")).toMatch(/order/);
  });
  it("refuses a diagram with a link or script", () => {
    expect(explainerIssues({ ...base, diagram: 'graph TD; A-->B; click A "https://x.test"' }).join(" ")).toMatch(/diagram/);
  });
});

describe("tidyExplainer", () => {
  it("strips a fenced diagram and drops blocks the template does not use", () => {
    const t = tidyExplainer({
      ...base, diagram: "```mermaid\ngraph TD\nA-->B\n```",
      timeline: [{ when: "1987", what: "stray event" }],
    });
    expect(t.diagram).toBe("graph TD\nA-->B");
    expect(t.timeline).toEqual([]);
  });
  it("falls back to steps for an unknown template", () => {
    expect(tidyExplainer({ ...base, template: "quiz-show" as never }).template).toBe("steps");
  });
});

describe("claimsOf", () => {
  it("numbers every sentence a learner reads, the keyed check answer included", () => {
    const claims = claimsOf(base);
    expect(claims.map((c) => c.id)).toEqual(claims.map((_, i) => i + 1));
    expect(claims.some((c) => /base pairing/.test(c.text))).toBe(true);
    expect(claims.find((c) => c.where === "check")?.text).toBe("What must be next to the target for Cas9 to cut? -> A PAM sequence");
  });
  it("adds compare cells, timeline events and the order", () => {
    const c = claimsOf({
      ...base, template: "compare",
      compare: { left: "Mitosis", right: "Meiosis", rows: [{ aspect: "Daughter cells", left: "2", right: "4" }] },
      timeline: [{ when: "1882", what: "Flemming describes mitosis." }],
      order: { prompt: "p", items: ["a", "b", "c"] },
    });
    expect(c.map((x) => x.text)).toEqual(expect.arrayContaining([
      "Mitosis, Daughter cells: 2", "Meiosis, Daughter cells: 4", "1882: Flemming describes mitosis.", "The correct order is: a -> b -> c",
    ]));
  });
});

describe("splitSentences", () => {
  it("keeps abbreviations and decimals whole", () => {
    expect(splitSentences("Pi is about 3.14. Use e.g. a circle. Then stop!")).toEqual(["Pi is about 3.14.", "Use e.g. a circle.", "Then stop!"]);
  });
});

describe("shuffledOrder", () => {
  it("is deterministic, a permutation, and never already solved", () => {
    for (const items of [["a", "b"], ["x", "y", "z"], ["1", "2", "3", "4", "5", "6", "7"]]) {
      const s = shuffledOrder(items);
      expect(shuffledOrder(items)).toEqual(s);
      expect([...s].sort()).toEqual(items.map((_, i) => i));
      expect(s.every((v, i) => v === i)).toBe(false);
    }
  });
});

import { ANIMALS, EQUATION, KINETIC } from "./fixtures";
import { sliderIssues } from "./explainer";

describe("new templates", () => {
  it("accepts the slider, groups and worked fixtures", () => {
    for (const e of [KINETIC, ANIMALS, EQUATION]) expect(explainerIssues(e)).toEqual([]);
  });
  it("refuses a slider formula it can't read or that names no variable", () => {
    expect(sliderIssues({ ...KINETIC.slider, formula: "0.5 * m * v**" }).join(" ")).toMatch(/can't be read/);
    expect(sliderIssues({ ...KINETIC.slider, formula: "0.5 * mass * v^2" }).join(" ")).toMatch(/uses mass/);
    expect(sliderIssues({ ...KINETIC.slider, formula: "window.alert(1)" }).length).toBeGreaterThan(0);
  });
  it("refuses a slider range that divides by zero", () => {
    const sl = { ...KINETIC.slider, formula: "m / v" };
    expect(sliderIssues(sl).join(" ")).toMatch(/no number somewhere/);
  });
  it("refuses bad ranges and names", () => {
    const bad = { ...KINETIC.slider, vars: [{ ...KINETIC.slider.vars[0], name: "m s", min: 5, max: 1 }] };
    expect(sliderIssues(bad).join(" ")).toMatch(/one word/);
  });
  it("refuses an item in two groups", () => {
    const e = { ...ANIMALS, groups: [{ name: "A", items: ["x", "y"] }, { name: "B", items: ["x", "z"] }] };
    expect(explainerIssues(e).join(" ")).toMatch(/only one group/);
  });
  it("clamps a slider's start into its range", () => {
    const t = tidyExplainer({ ...KINETIC, slider: { ...KINETIC.slider, vars: [{ ...KINETIC.slider.vars[0], value: 9999 }, KINETIC.slider.vars[1]] } });
    expect(t.slider.vars[0].value).toBe(2000);
  });
  it("puts the formula, groups and worked steps up for the check", () => {
    expect(claimsOf(KINETIC).some((c) => c.text.startsWith("Kinetic energy (J) = 0.5 * m * v^2"))).toBe(true);
    expect(claimsOf(ANIMALS).some((c) => c.text === "Mammals: Whale, Bat, Platypus")).toBe(true);
    expect(claimsOf(EQUATION).some((c) => /Answer: x = 4/.test(c.text))).toBe(true);
  });
});

describe("match, quiz and flashcards", () => {
  it("accepts the fixtures", () => {
    expect(explainerIssues(CELL_PARTS)).toEqual([]);
    expect(explainerIssues(PLANETS)).toEqual([]);
    expect(explainerIssues(FRENCH_DAYS)).toEqual([]);
  });
  it("needs enough terms, questions and cards", () => {
    expect(explainerIssues({ ...CELL_PARTS, terms: CELL_PARTS.terms.slice(0, 2) }).join(" ")).toMatch(/match/);
    expect(explainerIssues({ ...PLANETS, quiz: PLANETS.quiz.slice(0, 2) }).join(" ")).toMatch(/quiz/);
    expect(explainerIssues({ ...FRENCH_DAYS, cards: FRENCH_DAYS.cards.slice(0, 3) }).join(" ")).toMatch(/flashcards/);
  });
  it("checks every quiz question's key and choices", () => {
    const bad = { ...PLANETS, quiz: [...PLANETS.quiz.slice(0, 2), { ...PLANETS.quiz[2], answer_index: 3, choices: ["A", "a", "B"] }] };
    const issues = explainerIssues(bad).join(" ");
    expect(issues).toMatch(/quiz\[2\]\.answer_index/);
    expect(issues).toMatch(/quiz\[2\]\.choices/);
  });
  it("refuses two terms with the same meaning, and two cards with the same front", () => {
    const t = CELL_PARTS.terms;
    expect(explainerIssues({ ...CELL_PARTS, terms: [...t.slice(0, 3), { ...t[3], meaning: t[0].meaning }] }).join(" ")).toMatch(/own meaning/);
    const c = FRENCH_DAYS.cards;
    expect(explainerIssues({ ...FRENCH_DAYS, cards: [...c, { front: c[0].front, back: "x" }] }).join(" ")).toMatch(/own front/);
  });
  it("keeps quiz and cards only for their own template", () => {
    expect(tidyExplainer({ ...PLANETS, template: "steps" }).quiz).toEqual([]);
    expect(tidyExplainer({ ...FRENCH_DAYS, template: "steps" }).cards).toEqual([]);
    expect(tidyExplainer(PLANETS).quiz).toHaveLength(3);
  });
  it("puts every quiz key and every card in the self-check", () => {
    const qc = claimsOf(PLANETS).map((c) => c.text);
    expect(qc).toContain("Which is the largest planet? -> Jupiter");
    expect(qc.some((t) => t.startsWith("Jupiter is more than twice"))).toBe(true);
    expect(claimsOf(FRENCH_DAYS).map((c) => c.text)).toContain("Wednesday: mercredi");
  });
});
