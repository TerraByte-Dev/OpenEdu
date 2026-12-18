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
  quiz: [],
  cards: [],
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

/** A match explainer: the parts of a plant cell. */
export const CELL_PARTS: Explainer = {
  ...CAS9_RIGHT, template: "match", title: "Parts of a plant cell",
  answer: "A plant cell has parts with separate jobs: the nucleus holds the DNA, chloroplasts make food from light, and the wall keeps the cell's shape.",
  steps: [
    { heading: "Control", body: "The nucleus holds the DNA, which carries the instructions for the cell." },
    { heading: "Energy", body: "Chloroplasts capture light to make sugar. Mitochondria release energy from it." },
  ],
  terms: [
    { term: "Nucleus", meaning: "Holds the cell's DNA." },
    { term: "Chloroplast", meaning: "Makes sugar from light." },
    { term: "Mitochondrion", meaning: "Releases energy from sugar." },
    { term: "Cell wall", meaning: "A stiff layer that keeps the cell's shape." },
  ],
  check: { question: "Which part makes food from light?", choices: ["Nucleus", "Chloroplast", "Cell wall"], answer_index: 1, why: "Chloroplasts hold chlorophyll, which captures light to make sugar." },
  deeper: ["Do animal cells have chloroplasts?"],
};

/** A quiz explainer: the planets. */
export const PLANETS: Explainer = {
  ...CAS9_RIGHT, template: "quiz", title: "Planets quiz",
  answer: "Eight planets orbit the Sun: four small rocky ones close in, then four giants further out.",
  steps: [
    { heading: "Rocky planets", body: "Mercury, Venus, Earth and Mars are small and made of rock and metal." },
    { heading: "Giant planets", body: "Jupiter, Saturn, Uranus and Neptune are much bigger and mostly gas or ice." },
  ],
  terms: [],
  check: { question: "How many planets orbit the Sun?", choices: ["Seven", "Eight", "Nine"], answer_index: 1, why: "Pluto was reclassified as a dwarf planet in 2006, leaving eight." },
  deeper: ["Why is Venus hotter than Mercury?"],
  quiz: [
    { question: "Which planet is closest to the Sun?", choices: ["Venus", "Mercury", "Mars"], answer_index: 1, why: "Mercury orbits closest to the Sun." },
    { question: "Which is the largest planet?", choices: ["Saturn", "Jupiter", "Neptune"], answer_index: 1, why: "Jupiter is more than twice as massive as all the other planets together." },
    { question: "Which planet is known for its bright rings?", choices: ["Saturn", "Mars", "Earth"], answer_index: 0, why: "Saturn's rings of ice and rock are the brightest in the solar system." },
  ],
};

/** A flashcards explainer: French days of the week. */
export const FRENCH_DAYS: Explainer = {
  ...CAS9_RIGHT, template: "flashcards", title: "Days of the week in French",
  answer: "The French days are lundi, mardi, mercredi, jeudi, vendredi, samedi and dimanche. They are not capitalised.",
  steps: [
    { heading: "Planet names", body: "Most days come from Latin names of the planets: lundi from the Moon, mardi from Mars." },
    { heading: "No capital letter", body: "French writes the days in lower case, unlike English." },
  ],
  terms: [],
  check: { question: "What is Wednesday in French?", choices: ["Mardi", "Mercredi", "Jeudi"], answer_index: 1, why: "Mercredi comes from Mercury's day." },
  deeper: ["How do you say the months in French?"],
  cards: [
    { front: "Monday", back: "lundi" },
    { front: "Tuesday", back: "mardi" },
    { front: "Wednesday", back: "mercredi" },
    { front: "Thursday", back: "jeudi" },
    { front: "Friday", back: "vendredi" },
  ],
};
