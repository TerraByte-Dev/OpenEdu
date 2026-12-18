# Keeping up with the frontier

AI tutoring moves every few weeks. This is the standing process for noticing what changed, deciding
what OpenEdu (and TerraTutor after it) should take, and shipping it, without chasing every demo.

## The scorecard

Each row is a capability a learner would notice. "Frontier" is the best shipped example we know of,
with the date we last looked. Update a row when a radar entry changes it. Ratings: **ahead**, **level**,
**behind**, **missing**.

| Capability | OpenEdu now | Frontier (last checked) | Rating |
|---|---|---|---|
| One-off question → answer | Ask: an interactive explainer with 7 templates, no course built (`src/lib/ask/`) | Gemini Guided Learning: diagrams, video and a quiz per answer; ChatGPT Study Mode: questions first, in-chat quizzes (2026-12) | level on structure, behind on media |
| Interactive answers (generative UI) | Typed templates drawn by code: steps, compare, timeline, put-in-order, formula sliders, sort-into-groups, worked example | Claude artifacts and Gemini dynamic views write whole interactive pages per answer (2026) | behind on range, ahead on safety: nothing a model writes can run |
| Fact accuracy on an answer | Ask self-check: sentence-level verdicts, one rewrite, disputed lines shown. Chat replies: checked in the background after they land, a wrong line gets a note with the correction | Most study modes don't check at all | ahead |
| Persona continuity | One buddy on Home and in Ask, picked from the latest course's persona; pixel art that moves with the turn (working, answering, checked, disputed) | Eden (Argonaut): a named video-avatar tutor that leads, leaves notes between sessions, sets homework (2026) | behind |
| Voice | Read-aloud through the computer's own voices | Real-time voice with interruption (CHALK, Razumei, ChatGPT voice) | behind |
| Whiteboard / drawn explanations | Mermaid diagrams | Equations and graphs that build while the tutor talks, which you can point at (CHALK) | behind |
| Memory across courses | Per-course knowledge files only | ChatGPT Study Mode remembers across sessions; Gemini notebooks track strengths and focus areas | behind |
| Mastery and review | Levels, quizzes, flashcards, mastery per subtopic | Gemini notebooks: diagnostic, then lessons on weak spots | level |
| Runs offline on a small model | Yes, the core promise | Almost nobody | ahead |

Things we will **not** copy, whatever the engagement numbers: affection or relationship levels
(Grok's companions scored -10 to +15 and unlocked animations), guilt or streak pressure, a persona that
hides it is an AI. A tutor's warmth is in being patient, quick and right.

## The weekly radar

Once a week (or when something big ships), one pass, about 30 minutes, written to
`.dev/radar/YYYY-MM-DD.md` (local, gitignored):

1. **Scan.** X searches: `"AI tutor"`, `"tutor agent"`, `"study mode"`, `"generative UI" education`,
   `"learning app" demo`, `"voice tutor"`, plus what the people we follow there posted. Product changelogs:
   ChatGPT, Gemini, Claude, Khanmigo, Grok. Hacker News and Product Hunt for "tutor". Five to ten links,
   each with one line on what it does that we don't.
2. **Sort.** For each: does it change a scorecard row? Would a learner notice within one session? Can it
   run on a small local model, or only on a cloud one (then it is opt-in)?
3. **Pick at most one.** The single change with the best learner-noticeable gain for its size. Write it as
   an issue: what a learner sees, the smallest version, how we'll know it worked.
4. **Ship it behind a test**, the same rules as any change (`AGENTS.md`). A frontier idea that can't be
   tested on our own eval or a click test isn't ready.
5. **Update the scorecard** row and date.

## Next up (from the 2026-12-17 review)

1. **Self-check for chat replies.** Done 2026-12-17 (`reply-check.ts`). Next: let a learner pick a
   different Checking model for it, and measure how often a local e2b checker cries wolf.
2. **More templates.** Done 2026-12-17: `slider` (formula evaluated by a small parser, never by the
   model), `groups`, `worked`. Still to do: `label-the-diagram`, `map` (the offline library's maps).
3. **Ask history.** Save explainers (a new migration), so a learner can come back to one and "Make this a
   course" later, and the buddy can say "Last time you asked about Cas9".
4. **A buddy that remembers across courses.** A learner-visible, learner-editable "what Sage knows about
   you" card (interests, grade, what clicked), read into every prompt. Visible on purpose: no hidden profile.
5. **Animated buddy.** First pass done 2026-12-17 (`companion/mood.ts`): whole-sprite moods driven by the
   turn. Next: per-persona eye and mouth frames so the blink and talking are on the face, not the body.
6. **Voice in, voice out.** Push-to-talk with an on-device speech model where the computer can run one.
