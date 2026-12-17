import { describe, expect, it } from "vitest";
import { BUDDY_BANNED, buddyFor, buddyLine, buddyName, buddyWorking } from "./buddy";

describe("buddyFor", () => {
  it("is the recent course's persona, else the default", () => {
    expect(buddyFor({ title: "Algebra", sprite_id: "euler" }).id).toBe("euler");
    expect(buddyFor({ title: "Old", sprite_id: null }).id).toBe("sage");
    expect(buddyFor(null).id).toBe("sage");
  });
  it("has a friendly name", () => {
    expect(buddyName(buddyFor(null))).toBe("Sage");
    expect(buddyName(buddyFor({ title: "x", sprite_id: "ada" }))).toBe("ADA-9");
  });
});

describe("buddyLine", () => {
  const cases = [
    { learnerName: "Sam", hour: 9, recent: null, minutesToday: 0, dailyGoal: null },
    { learnerName: "Sam", hour: 23, recent: null, minutesToday: 0, dailyGoal: 15 },
    { learnerName: "Sam", hour: 15, recent: { title: "Algebra" }, minutesToday: 0, dailyGoal: 15 },
    { learnerName: "Sam", hour: 15, recent: { title: "Algebra" }, minutesToday: 5, dailyGoal: 15 },
    { learnerName: "Sam", hour: 15, recent: { title: "Algebra" }, minutesToday: 20, dailyGoal: 15 },
  ];
  it("fits the situation", () => {
    expect(buddyLine(cases[2])).toMatch(/pick up Algebra/);
    expect(buddyLine(cases[3])).toMatch(/keep going with Algebra/);
    expect(buddyLine(cases[4])).toMatch(/15 minutes for today/);
  });
  it("never guilts, pressures or claims feelings", () => {
    const lines = [...cases.map(buddyLine), ...(["writing", "checking", "fixing", "rechecking"] as const).map((s) => buddyWorking("Sage", s))];
    for (const line of lines) for (const re of BUDDY_BANNED) expect(line).not.toMatch(re);
  });
});
