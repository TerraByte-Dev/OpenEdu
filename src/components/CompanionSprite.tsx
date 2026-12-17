// CompanionSprite — pixel-headshot renderer for the active tutor persona (Phase 4b).
//
// Renders the crisp 128x128 headshot scaled down with `image-rendering: pixelated`. With a `mood`
// (lib/companion/mood.ts) it moves: breathe and blink at rest, sway while working, bob while answering,
// one hop when a check passes, a tilt when one disputes something (index.css .buddy-*). Without one it
// is still, as in the persona pickers. Falls back to a neutral robot
// glyph when the id resolves to no registered persona — covers legacy NULL sprite_id and any future
// art swap that lands before its PNG does.

import { getSpritePersona } from "../lib/sprites/registry";
import { moodBubble, moodLabel, type BuddyMood } from "../lib/companion/mood";

interface CompanionSpriteProps {
  spriteId?: string | null;
  size?: number;
  className?: string;
  title?: string;
  /** What the buddy is doing. Leave out for a still sprite. */
  mood?: BuddyMood;
}

export function CompanionSprite({ spriteId, size = 40, className = "", title, mood }: CompanionSpriteProps) {
  const persona = getSpritePersona(spriteId);
  const dim = { width: size, height: size };

  if (!persona) {
    return (
      <div
        className={`flex items-center justify-center rounded-lg bg-panel-lite border border-[var(--rule)] text-[var(--ink-faint)] ${className}`}
        style={dim}
        title={title ?? "Tutor"}
        aria-hidden
      >
        <span style={{ fontSize: size * 0.5, lineHeight: 1 }}>🤖</span>
      </div>
    );
  }

  const img = (
    <img
      src={persona.imagePath}
      alt={mood ? moodLabel(persona.displayName, mood) : persona.displayName}
      title={title ?? persona.displayName}
      width={size}
      height={size}
      className={`rounded-lg bg-panel-lite border border-phosphor/30 ${mood ? "buddy-img" : className}`}
      style={{ ...dim, imageRendering: "pixelated", objectFit: "contain" }}
      draggable={false}
    />
  );
  if (!mood) return img;
  const bubble = moodBubble(mood);
  return (
    // Keyed by mood so a hop or a tilt starts fresh each time the mood changes.
    <span key={mood} className={`buddy buddy-${mood} ${className}`} style={dim} data-mood={mood}>
      {img}
      {bubble && <span className="buddy-bubble" aria-hidden>{bubble}</span>}
    </span>
  );
}
