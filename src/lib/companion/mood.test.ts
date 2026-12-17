import { describe, expect, it } from "vitest";
import { buddyMood, moodBubble, moodLabel, type BuddyMood } from "./mood";
import { BUDDY_BANNED } from "./buddy";

describe("buddyMood", () => {
  it("follows the turn, in priority order", () => {
    expect(buddyMood({})).toBe("idle");
    expect(buddyMood({ working: true })).toBe("thinking");
    expect(buddyMood({ working: true, speaking: true })).toBe("talking");
    expect(buddyMood({ check: "checked" })).toBe("cheer");
    expect(buddyMood({ check: "fixed" })).toBe("cheer");
    expect(buddyMood({ check: "disputed" })).toBe("hmm");
    expect(buddyMood({ check: "unchecked" })).toBe("idle");
    expect(buddyMood({ check: "disputed", working: true })).toBe("thinking");
  });

  it("claims no feelings in what it shows or reads out", () => {
    const moods: BuddyMood[] = ["idle", "thinking", "talking", "cheer", "hmm"];
    for (const m of moods) {
      for (const text of [moodBubble(m), moodLabel("SAGE", m)]) {
        for (const re of BUDDY_BANNED) expect(text).not.toMatch(re);
        expect(text).not.toMatch(/\b(happy|sad|proud|love|miss|excited|feel)/i);
      }
    }
  });
});
