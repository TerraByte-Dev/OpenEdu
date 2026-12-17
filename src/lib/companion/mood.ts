// What the tutor buddy's sprite is doing, from what the app is doing. Never from an affection score, a
// streak or time away: the buddy moves because the turn moves (FRONTIER.md "Animated buddy").
//
// The sprites are single 128x128 PNGs, so the motion is whole-sprite and drawn by CSS (index.css
// .buddy-*): a slow breathe and a screen "blink" (a brief dim) at rest, a sway while the model works, a
// bob while a reply streams or is read aloud, one hop when a check passes, a tilt when a second read
// disputes something. prefers-reduced-motion stops all of it; the small thought bubble stays, still.
// Pure and tested; components/CompanionSprite.tsx draws it.

export type BuddyMood = "idle" | "thinking" | "talking" | "cheer" | "hmm";

export interface BuddyMoodInput {
  /** The model is working on something for the learner (a draft, a check, a turn with no text yet). */
  working?: boolean;
  /** Words are arriving or being read aloud. */
  speaking?: boolean;
  /** How the last answer's check came out, if it had one. */
  check?: "checked" | "fixed" | "disputed" | "unchecked" | null;
}

/** Speaking beats working (text is on screen), working beats a past result, and a result beats rest. */
export function buddyMood(input: BuddyMoodInput): BuddyMood {
  if (input.speaking) return "talking";
  if (input.working) return "thinking";
  if (input.check === "checked" || input.check === "fixed") return "cheer";
  if (input.check === "disputed") return "hmm";
  return "idle";
}

/** The little bubble beside the sprite, if any. Symbols, not words: nothing here claims a feeling. */
export function moodBubble(mood: BuddyMood): string {
  switch (mood) {
    case "thinking": return "…";
    case "hmm": return "?";
    default: return "";
  }
}

/** For screen readers: what the buddy is doing, in the plain words the rest of the app uses. */
export function moodLabel(name: string, mood: BuddyMood): string {
  switch (mood) {
    case "thinking": return `${name} is working on it`;
    case "talking": return `${name} is answering`;
    case "cheer": return `${name}: the answer was double-checked`;
    case "hmm": return `${name}: something here may be wrong`;
    default: return name;
  }
}
