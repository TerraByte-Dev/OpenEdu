import { describe, expect, it } from "vitest";
import { explain, fixMessage, HOST_INPUT_SCHEMA, EXPLAIN_TOOL_DESCRIPTION } from "./explain";
import { KINETIC, CAS9_RIGHT } from "../../src/lib/ask/fixtures";

describe("explain", () => {
  it("accepts a whole explainer and keeps it as the desktop app would", () => {
    const r = explain(KINETIC);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.explainer.slider.formula).toBe("0.5 * m * v^2");
      expect(r.summary).toContain("sliders for");
    }
  });

  it("accepts one with the unused blocks left out", () => {
    const { compare: _c, timeline: _t, order: _o, slider: _s, groups: _g, worked: _w, ...core } = CAS9_RIGHT;
    const r = explain(core);
    expect(r.ok).toBe(true);
  });

  it("sends a broken one back with each problem named, for the host's model to fix", () => {
    const r = explain({ ...KINETIC, slider: { ...KINETIC.slider, formula: "0.5 * m * speed^2" } });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.issues.join(" ")).toMatch(/speed/);
      expect(fixMessage(r.issues)).toContain("call explain again");
    }
    const bad = explain({ ...CAS9_RIGHT, check: { ...CAS9_RIGHT.check, answer_index: 9 } });
    expect(bad.ok).toBe(false);
  });

  it("asks only for what every explainer needs, and describes every template", () => {
    expect(HOST_INPUT_SCHEMA.required).toEqual(["template", "title", "answer", "steps", "check"]);
    for (const t of ["steps", "compare", "timeline", "order", "slider", "groups", "worked"]) expect(EXPLAIN_TOOL_DESCRIPTION).toContain(`"${t}"`);
  });
});
