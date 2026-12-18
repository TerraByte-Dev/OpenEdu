import type { Explainer } from "./explainer";

/** The Cas9 answer as the 2026-12-17 recording run first wrote it: the PAM line is wrong. */
export const CAS9_WRONG: Explainer = {
  template: "steps",
  title: "How Cas9 finds where to cut",
  answer: "Cas9 carries a guide RNA that matches the target DNA. It cuts only where the guide matches next to a short PAM sequence.",
  steps: [
    { heading: "Scan for a PAM", body: "The guide RNA checks each PAM by base pairing with it. Only a matching PAM lets Cas9 stay on the DNA." },
    { heading: "Unzip and match", body: "Cas9 opens the DNA next to the PAM. The guide RNA pairs with the target strand." },
    { heading: "Cut", body: "When the match is complete, Cas9 cuts both strands of the DNA." },
  ],
  terms: [{ term: "PAM", meaning: "A short DNA sequence next to the target, such as NGG." }],
  diagram: "",
  check: {
    question: "What must be next to the target for Cas9 to cut?",
    choices: ["A PAM sequence", "A stop codon", "A promoter"],
    answer_index: 0,
    why: "Cas9 only binds and cuts DNA next to a PAM.",
  },
  deeper: ["Why does the PAM matter for CRISPR design?"],
  compare: { left: "", right: "", rows: [] },
  timeline: [],
  order: { prompt: "", items: [] },
  slider: { formula: "", result_label: "", result_unit: "", vars: [] },
  groups: [],
  worked: { problem: "", steps: [], answer: "" },
};

/** The same answer with the PAM line right: the Cas9 protein reads the PAM. */
export const CAS9_RIGHT: Explainer = {
  ...CAS9_WRONG,
  steps: [
    { heading: "Scan for a PAM", body: "The Cas9 protein itself reads the PAM through its own amino acids. No RNA pairs with the PAM." },
    ...CAS9_WRONG.steps.slice(1),
  ],
};

/** A slider explainer: kinetic energy from mass and speed. */
export const KINETIC: Explainer = {
  ...CAS9_RIGHT, template: "slider", title: "Kinetic energy",
  answer: "Kinetic energy is the energy of motion: half the mass times the speed squared, so doubling speed gives four times the energy.",
  steps: [
    { heading: "Mass counts once", body: "Twice the mass at the same speed carries twice the energy." },
    { heading: "Speed counts twice", body: "Speed is squared, so twice the speed carries four times the energy." },
  ],
  terms: [{ term: "Joule", meaning: "The unit of energy. One joule moves 1 newton through 1 metre." }],
  check: { question: "A car doubles its speed. Its kinetic energy becomes:", choices: ["Twice as much", "Four times as much", "The same"], answer_index: 1, why: "Energy grows with the square of speed: 2 squared is 4." },
  deeper: ["Why do faster crashes do so much more damage?"],
  slider: { formula: "0.5 * m * v^2", result_label: "Kinetic energy", result_unit: "J", vars: [
    { name: "m", label: "Mass", unit: "kg", min: 1, max: 2000, step: 1, value: 1000 },
    { name: "v", label: "Speed", unit: "m/s", min: 0, max: 40, step: 1, value: 10 },
  ] },
};

/** A groups explainer: mammals vs reptiles. */
export const ANIMALS: Explainer = {
  ...CAS9_RIGHT, template: "groups", title: "Mammal or reptile?",
  answer: "Mammals have hair and feed their young milk. Reptiles have scales and most lay eggs.",
  steps: [
    { heading: "Look at the skin", body: "Hair or fur means mammal. Dry scales mean reptile." },
    { heading: "Think about babies", body: "Mammals feed their babies milk, even the few that lay eggs." },
  ],
  terms: [],
  check: { question: "A platypus lays eggs. What is it?", choices: ["A reptile", "A mammal", "A bird"], answer_index: 1, why: "It has fur and feeds its young milk, so it is a mammal that lays eggs." },
  deeper: ["Are birds reptiles?"],
  groups: [
    { name: "Mammals", items: ["Whale", "Bat", "Platypus"] },
    { name: "Reptiles", items: ["Snake", "Turtle", "Gecko"] },
  ],
};

/** A worked explainer: a one-step equation. */
export const EQUATION: Explainer = {
  ...CAS9_RIGHT, template: "worked", title: "Solving 2x + 3 = 11",
  answer: "Undo what was done to x, in reverse order: subtract 3 from both sides, then divide both sides by 2. x = 4.",
  steps: [
    { heading: "Keep it balanced", body: "Whatever you do to one side of the equals sign, do to the other." },
    { heading: "Undo in reverse", body: "x was doubled, then 3 was added, so take away 3 first, then halve." },
  ],
  terms: [],
  check: { question: "To solve 3x - 2 = 10, what do you do first?", choices: ["Divide by 3", "Add 2 to both sides", "Subtract 10"], answer_index: 1, why: "Undo the last thing done to x first: the minus 2." },
  deeper: ["What if x is on both sides?"],
  worked: { problem: "Solve 2x + 3 = 11.", steps: [
    { prompt: "What do we undo first?", work: "Subtract 3 from both sides: 2x = 8." },
    { prompt: "What's left to undo?", work: "Divide both sides by 2: x = 4." },
    { prompt: "How can we check it?", work: "Put 4 back in: 2 × 4 + 3 = 11. It works." },
  ], answer: "x = 4" },
};
