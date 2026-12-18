import { describe, expect, it } from "vitest";
import { explainerPageHtml } from "./page-html";
import { CAS9_RIGHT } from "./fixtures";
import type { Explainer } from "./explainer";

const nasty: Explainer = {
  ...CAS9_RIGHT,
  title: '<script>alert(1)</script>',
  answer: '"><img src=x onerror=alert(1)>',
  template: "order",
  order: { prompt: "Put <b>these</b> in order", items: ["one & two", "<i>three</i>", "four"] },
};

describe("explainerPageHtml", () => {
  it("escapes every model-written string", () => {
    const html = explainerPageHtml(nasty, "checked", "OpenEdu");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<i>three</i>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("one &amp; two");
  });
  it("reaches nothing on the network", () => {
    const html = explainerPageHtml(CAS9_RIGHT, "fixed", "OpenEdu");
    expect(html).not.toMatch(/(?:src|href)=["']?(?:https?:)?\/\//i);
    expect(html).not.toMatch(/@import|url\(/i);
    expect(html).toContain("default-src 'none'");
  });
  it("draws the chosen template and says how it was checked", () => {
    const cmp = explainerPageHtml({
      ...CAS9_RIGHT, template: "compare",
      compare: { left: "Mitosis", right: "Meiosis", rows: [{ aspect: "Cells made", left: "2", right: "4" }] },
    }, "disputed", "OpenEdu");
    expect(cmp).toContain("<th>Mitosis</th>");
    expect(cmp).toContain("data-row");
    expect(cmp).toContain("may be wrong");
    const ord = explainerPageHtml(nasty, "checked", "OpenEdu");
    expect(ord.indexOf("Your turn")).toBeLessThan(ord.indexOf("Step by step"));
    expect((ord.match(/data-i="/g) ?? []).length).toBe(3);
  });
});

import { ANIMALS, EQUATION, KINETIC } from "./fixtures";

describe("explainerPageHtml, hands-on templates", () => {
  it("ships the slider's formula as data, never as code", () => {
    const html = explainerPageHtml({ ...KINETIC, slider: { ...KINETIC.slider, result_label: '"><script>x()</script>' } }, "checked", "OpenEdu");
    expect(html).toContain('class="slider" data-ast="{&quot;k&quot;:&quot;bin&quot;');
    expect(html).not.toContain("<script>x()");
    expect(html).not.toMatch(/new Function|eval\(/);
  });
  it("draws groups and the worked example before the steps", () => {
    for (const e of [ANIMALS, EQUATION]) {
      const html = explainerPageHtml(e, "checked", "OpenEdu");
      expect(html.indexOf(e.template === "groups" ? "Sort each one" : "Work it through")).toBeLessThan(html.indexOf("Step by step"));
    }
    expect((explainerPageHtml(ANIMALS, "checked", "OpenEdu").match(/class="grp"/g) ?? []).length).toBe(6);
  });
});
