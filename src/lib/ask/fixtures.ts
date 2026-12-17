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
};

/** The same answer with the PAM line right: the Cas9 protein reads the PAM. */
export const CAS9_RIGHT: Explainer = {
  ...CAS9_WRONG,
  steps: [
    { heading: "Scan for a PAM", body: "The Cas9 protein itself reads the PAM through its own amino acids. No RNA pairs with the PAM." },
    ...CAS9_WRONG.steps.slice(1),
  ],
};
