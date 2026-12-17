// The tutor buddy outside a course: who greets the learner on Home and answers Ask questions.
//
// Before this, a persona (sprites/registry.ts) lived only inside one course: picked when the course was
// built, gone on Home. Frontier companions (Grok's, Character-style tutors, Eden) feel friendly because the
// same character is there every time, knows what you were doing, and talks first. This module is that
// continuity, written by code: no model call, no stored state of its own, nothing that can drift.
//
// Lines a companion must never say, because they are how companion apps keep people hooked rather than
// how a good tutor talks: guilt ("I missed you", "you left me"), pressure ("don't break your streak"),
// claims of feelings, or anything that hides that it is an AI. Grok's affection levels are the opposite
// of what a learning buddy should do; there is no affinity score here. buddy.test.ts holds the line.
// Pure.

import { DEFAULT_SPRITE_ID, getSpritePersona, type SpritePersona } from "../sprites/registry";

export interface BuddyCourse { title: string; sprite_id?: string | null }

/** The buddy is the persona of the course studied most recently, or the default tutor before any course. */
export function buddyFor(recent: BuddyCourse | null): SpritePersona {
  return getSpritePersona(recent?.sprite_id) ?? getSpritePersona(DEFAULT_SPRITE_ID)!;
}

/** A friendly display name: "SAGE" → "Sage", "ADA-9" stays as it is (a model number is part of the name). */
export function buddyName(p: SpritePersona): string {
  return /\d/.test(p.displayName) ? p.displayName : p.displayName.charAt(0) + p.displayName.slice(1).toLowerCase();
}

export interface BuddyContext {
  learnerName: string;
  hour: number;
  recent: BuddyCourse | null;
  minutesToday: number;
  dailyGoal: number | null;
}

/** What the buddy says on Home, under the greeting. One line, picked by the situation, never by chance. */
export function buddyLine(c: BuddyContext): string {
  const goalMet = c.dailyGoal !== null && c.minutesToday >= c.dailyGoal;
  if (goalMet) return `That's your ${c.dailyGoal} minutes for today. Anything else you're curious about, just ask.`;
  if (c.recent && c.minutesToday > 0) return `Good work so far today. Want to keep going with ${c.recent.title}, or ask me something new?`;
  if (c.recent) return `Ready when you are. We can pick up ${c.recent.title}, or you can ask me anything.`;
  if (c.hour >= 21 || c.hour < 5) return "Late-night question? Ask me anything and I'll keep it short.";
  return "Ask me anything. I'll answer with a short, interactive explainer, and we can turn it into a full course if you want more.";
}

/** What the buddy says while an Ask answer is being made, by stage. */
export function buddyWorking(name: string, stage: "writing" | "checking" | "fixing" | "rechecking"): string {
  switch (stage) {
    case "writing": return `${name} is working out the answer…`;
    case "checking": return `${name} is double-checking each fact…`;
    case "fixing": return `${name} caught a mistake and is fixing it…`;
    case "rechecking": return `${name} is checking the fix…`;
  }
}

/** Words a buddy line must never contain (buddy.test.ts sweeps every line through it). */
export const BUDDY_BANNED = [/missed you/i, /\bstreak\b/i, /don'?t leave/i, /\bi feel\b/i, /\blonely\b/i, /\bi love\b/i, /left me/i];
