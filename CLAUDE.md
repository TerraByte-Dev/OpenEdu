# OpenEdu

TerraByte's open-source AI tutor for one learner. Tauri v2 + React 19 + TypeScript + SQLite. Bring-your-own-key — runs offline-first on local Ollama, with cloud (OpenAI / Anthropic) as alternates.
Family, class and school features (usage modes, the teacher view, learner groups, the K-1 early-learner
screens, the learning record) are not part of OpenEdu: they live in TerraTutor, a separate commercial
edition by TerraByte Solutions. Don't add them back here.
Smallest model **verified end to end (generation + tutoring)**: `gemma4:e4b`. It behaves like ~4B at
inference (Matformer), but the Ollama tag is **9.6GB on disk** (`ollama list`, Q4_K_M) — size a machine
from the download, not the effective parameter count. (Google publishes a much smaller official QAT
Q4_0 GGUF; that is a different artifact from the Ollama tag, so don't quote one figure for the other.)

Smallest model the **harness** is verified on: `qwen3.5:0.8b`, **1.0GB** — it passes
`preflightStructuredOutput` and tool-calls cleanly, but **only with `think: false`** (see
`OLLAMA_THINK_OFF` in `llm.ts`; without it the model burns its whole window reasoning and returns an
empty string). The plumbing works at 1.0GB; the **tutoring does not hold up**. On the held-out
near-miss questions (`src/lib/eval/results/2026-11-06-heldout-dev.md`) 38 of 54 answers misused a
note or invented a fact. Do not call it verified or recommend it for tutoring.

Best measured fit for an 8 GB machine so far: `gemma4:e2b` (4.6GB): 0 of 54 harmful near-miss answers,
78% of positives (bar: 80%). Same results file.

Anything below is *untested*, not unsupported: the harness is built to degrade. There is no measured
hardware floor — every number in this repo was taken on an RTX 3070 laptop.

The repo is on GitHub under `TerraByte-Dev`.

**Dev:** `npm run tauri dev` from project root.
**Test:** `npm test` (vitest) — fast unit tests over the pure logic modules (no DOM/Tauri). DOM-coupled UI is verified live in the dev app (the jsdom exceptions are listed in `AGENTS.md` › Tests).
**Eval:** `npm run eval` — benchmarks from a terminal against local Ollama, through the real kernel, no Tauri app. Options are `EVAL_*` env vars: [`src/lib/eval/headless/README.md`](src/lib/eval/headless/README.md).

**Outside contributors and their agents: the rules in @AGENTS.md apply to you** (branching, draft PRs, what not to touch).

Full architecture tour: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Contributor workflow: [`CONTRIBUTING.md`](CONTRIBUTING.md). (Local-only scratch notes live under `.dev/`, gitignored — not part of the repo.)

---

## Architecture orientation

- `src/lib/db.ts` — SQLite CRUD for every table the app uses (`courses`, `syllabuses`, `tutor_instructions`, `notes`, `chat_messages`, `quiz_attempts`, `quiz_questions`, `user_progress`, `lessons`, `lesson_checks`, `flashcards`, `learners`). Holds the active learner: course listing, creation and `getCourse` are scoped to it, and nothing reads across learners. Tables from removed features (`app_config`, `learner_groups`, `early_attempts`, `learner_days`, `monthly_records`) stay in the schema, unread; see `docs/ARCHITECTURE.md` › Data & storage for which migration-18 writes the app still makes. `getDb()` switches the file to WAL on open, and keeps a failed migration for the session (the plugin will not migrate twice in one process; `StartupFailed.tsx` says to reopen the app; docs/ARCHITECTURE.md "A migration that fails"); `checkDatabaseHealth()` (boot `quick_check`) and `backupLearnerData()` (`VACUUM INTO` a `.partial`, renamed by `backup.rs` once whole) sit on the pure `src/lib/db-resilience.ts`. Per-connection PRAGMAs from JS are unreliable (sqlx pool of up to 10, recycled); sqlx already sets `foreign_keys=ON` and `busy_timeout` 5 s on every connection.
- `src/lib/learners.ts` / `learner-pin.ts` — one learner, plus the installs that added several in an earlier version: the picker-visibility rule (one learner with no PIN goes straight in), `needsPin`, `learnerMenuActions` (a former class or school install, read from the old `app_config usage_mode`, offers no delete-yourself and no new PIN), the course-ownership guard, name rules, PBKDF2 PINs; `pin-pad.ts` is the PIN pad's keyboard (Enter on a focused button never also submits). The app never adds a learner and never drops one or their PIN. Pure and tested; `db-learners.test.ts` runs a class-mode database from migration 19 through the launch and picker paths. See `docs/ARCHITECTURE.md` › Data & storage.
- `src/lib/grade.ts` / `speech.ts` — a learner's grade (K-12 or not set, migration 15): the band, the system prompt's reading-level line (none when not set, so the prompt is byte-identical), K-2 text size (chat, its question and Allow / Don't allow cards, lessons, quizzes and level tests and their results and safety notice, flashcards and their delete confirm) and auto read-aloud (replies, and those cards as they appear: `chatCardSpeech`). `speech.ts` turns a reply's markdown/LaTeX (or a lesson, a quiz question through `questionSpeech`, or a results row through `resultSpeech`) into speakable text and picks an on-device voice; `useReadAloud.ts` is the thin `speechSynthesis` shell.
- `src/lib/dictionary.ts` — offline word lookup (#251) over `public/dictionary/`, which `scripts/build-dictionary.mjs` builds from Open English WordNet 2025 (CC BY 4.0, pinned archive hashes). 667 shards by two-letter prefix plus `exceptions.json`; candidates are the word, its irregular bases (went → go) and WordNet's suffix rules, kept only if they're headwords. A form can return several headwords ("saw" → saw, see); choosing between them is left to the caller. A headword reached through an irregular-form list carries the parts of speech it is a form in (`inflects`: "lay" → the verb "lie"), and the note shows only those, with room kept beside the exact headword. Nothing calls a model. The tutor turn reads it through `src/lib/kernel/defineWord.ts`: when the student's newest message asks what a word means, and it is not a safety disclosure (`isSafetyDisclosure` with the learner's grade), the kernel appends the entry and a short note after the student's text (no model call, system prompt unchanged; `docs/BENCHMARKS.md` lever 18). Before that, a deterministic child-safety filter in the same file (`childSafeSense`, `childSafeExample`, `blockedWord`) leaves out sexual, slur, drug and profanity senses, violent and unwanted-touch examples, or the whole note (also when a quoted sentence uses a removed first sense and no kept sense fits it); `src/lib/eval/headless/define-safety.test.ts` sweeps every headword through it and pins the counts. When the message quotes a sentence that contains the word, `src/lib/kernel/senseRank.ts` first orders each headword's senses by word overlap with that sentence (lever 19, simplified Lesk; stored order otherwise, and the request is then byte-identical); the caps and the filter apply after it. The turn result carries the entry exactly as the tutor got it (`dictionaryShown`); `src/lib/dictionary-card.ts` lays it out and `src/components/DictionaryCard.tsx` shows it under the reply (open for grade 3+ and no grade, closed behind "Show the dictionary entry" for K-2), kept in memory for the app session only, never saved or sent. Settings › About carries the WordNet credit (`DICTIONARY_CREDIT`) and shows the shipped licence texts in place (`readLicence`).
- `src/lib/raise-hand.ts` + `src/components/RaiseHand.tsx` — Raise hand: tap-only help in the lesson reader and Review (never in a quiz or level test). 3-5 stuck points per lesson, each with another way / a worked example / a hint, written by the lesson's model with the lesson (or on the first Raise hand for an older lesson, `curriculum.ts lessonHelpFor`) from the topic, syllabus and lesson text only, and stored in `lessons.help_json` (migration 21). A session reads stored help and calls no model; "Did this help?" stays in memory. See `docs/ARCHITECTURE.md` › Raise hand.
- `src/lib/course-resources.ts` — the Library cards a course's Resources tab recommends: each of the topic, the subtopic titles and their key concepts scored on its own, kept at the grounding floor (`kernel/ground.ts MIN_LIBRARY_SCORE`), a key concept's card only when the topic or a title also matches it; a one-word text inside a longer card name counts only when the card's tags name that word (`oneWordNeedsTag` in `library-rank.ts`; a tag's "-es"/"-ies" plural counts); none rather than unrelated ones (the tab then lists the Library A to Z).
- `src/lib/ai-notice.ts` — besides the AI disclosure and the break reminder, whether a lesson was checked (Fable's decisions, 2026-11-16): the grown-up note "About the lessons" above the Checking model picker in Settings › Models (`lessonsNote(input)` from `store.ts getLessonsNoteInput`, `views/settings/LessonsNote.tsx`: checked, self-review, unchecked with a cloud course model, unchecked on `gemma4:e2b`, unchecked on another local model, the first that holds) and one caption line at the foot of each lesson (`lessonStatusLine`). A lesson is "checked" only when a cloud Checking model other than the model that wrote it (`lessonCheckCounts`, `sameModel`: provider and name, trimmed, case-insensitive) reviewed every part of it when it was written: `curriculum.ts generateLesson` stores that in `lesson_checks` (migration 22), never from a setting. One figure, in the `gemma4:e2b` body only, with its provenance in the copy (Fable's decision: it was measured on a close copy of OpenEdu's lesson writer, so that sentence stays until OpenEdu's own `generateLesson` has a held-out e2b run). A local writer gets the nudge `LESSONS_NOTE_NUDGE_LOCAL` only when a cloud key is saved and that company's notice confirmed (Fable's decision). Never "your child"; the nudges say what is sent ("the course topic as the learner typed it and the lesson text, and nothing else"). See `docs/ARCHITECTURE.md` › Whether a lesson was checked.
- `src/lib/ask/` — Ask: Home's one box ("Ask anything, or name something to learn"). `route.ts` decides by code whether the words are a one-off question or a subject (the other button is always offered). A question gets an **Explainer**, not a course: `explainer.ts` is the typed shape (short answer, steps revealed one at a time, terms, an optional Mermaid diagram, one check question, follow-ups) plus one interactive template the model picks: `steps`, `compare` (blurred cells, click to check), `timeline`, `order` (the learner orders shuffled steps), `slider` (1-3 sliders drive a formula the model writes; `formula.ts` parses it into a small arithmetic tree, never `eval`, and `explainerIssues` rejects one that uses unknown names or goes non-finite at any corner of the ranges), `groups` (sort items into 2-4 groups) `worked` (a worked example revealed step by step after the learner tries it), `match` (pair each term with its meaning; the terms list is hidden so it gives nothing away), `quiz` (a round of 3 to 5 questions shaped like the check question, scored at the end) or `flashcards` (flip, then Got it or Again until every card is known). `route.ts` also sends "quiz me", "flashcards for" and "help me memorize" to Ask. The model only fills fields; `components/AskPanel.tsx` and `page-html.ts` (an offline, escaped, CSP-locked web page for "Copy as a web page") draw every interactive part. `ask.ts` runs it: the safety gate (`isSafetyDisclosure`, no model call), the draft, then `check.ts`'s self-check in a fresh context (every sentence numbered and judged; any false one → one rewrite naming the error and its correction → a second check; what is still false is shown as disputed, a failed check is labelled unchecked). Born from the 2026-12-17 Cas9 PAM error (`ask.test.ts`). Chat replies get the same checker after they land (`reply-check.ts`, run by `ChatTab`): the reply's declarative sentences only (questions, encouragement and instructions are left out, and a reply with fewer than 2 statements is not checked), in the background, never on a stopped or cut-off reply or a disclosure turn; a statement called false gets a note under the reply with the correction and an "Ask the tutor about this" button that fills the box. The reply is never rewritten; the note is session-only (`chat-fact-check.test.ts`). Answers live in memory only (no migration yet). `src/lib/companion/buddy.ts` — the tutor buddy outside a course: the recent course's persona greets the learner on Home and answers Ask, with code-written lines that never guilt, pressure or claim feelings (`BUDDY_BANNED`). `mood.ts` moves the sprite from what the app is doing, never from a score: breathe and a screen blink at rest, sway while the model works, bob while a reply streams or is read aloud, one hop when a check passes, a tilt when a second read disputes something (CSS `.buddy-*` in `index.css`, off under reduced motion; `CompanionSprite`'s `mood` prop, left out in the pickers).
- `host-app/` — the same explainers inside Claude, ChatGPT and other MCP Apps hosts: an MCP server (its own package, not part of the desktop build) with one tool, `explain`. The host's model fills `Explainer`'s fields (the tool description is `EXPLAINER_FIELD_GUIDE`, the same text Ask's prompt uses), `explainerIssues` checks them (problems go back as a tool error for the host to fix) and `explainerBodyHtml` + `EXPLAINER_SCRIPT` from `page-html.ts` draw it in the host's frame. No model calls, storage or accounts. See `host-app/README.md`.
- `src/lib/chatgpt-plan/` — "Use your ChatGPT plan": OpenAI paid for with the family's ChatGPT Plus or Pro plan
  (Sign in with ChatGPT for open-source tools) instead of an API key. `protocol.ts` (pure): dynamic
  registration (`dynamic_agent_client` first, then the issued `oaiapp_` client ID kept for good), PKCE S256,
  state and nonce, the callback and ID-token checks (RS256 against OpenAI's keys), token refresh, the
  models list and each documented plan error in plain words. `responses.ts` (pure but for the fetch it is
  given): the Responses API body (store false, stream true, instructions, function tools, a strict JSON
  schema; no temperature) and the stream read into llm.ts's events, where only `response.completed` is
  success. `session.ts`: the sign-in through the Rust listener, tokens in their own store file
  (`chatgpt-plan.json`, never in a settings export), one shared refresh. `LLMConfig.openaiPlan` (from
  `openai_auth` = "plan", `store.ts getLLMProvider`) sends every OpenAI path in llm.ts there. Settings ›
  Provider & Models › "Pay for OpenAI with" (`views/settings/ChatGptPlan.tsx`) follows OpenAI's UI
  guidelines. Tested against the documented formats only (`llm-chatgpt-plan.test.ts`); no live sign-in has
  been run yet.
- `src/lib/llm.ts` — provider abstraction (Ollama / OpenAI / Anthropic), streaming chat, schema-enforced structured output, tier detection, preflight check.
- `src/lib/curriculum.ts` — the agent harness. Research → outline → tutor instructions → 6 syllabuses. All schema-enforced. Entry point: `runGenerationPipeline`.
- `src/lib/knowledge.ts` — persistent per-course knowledge files (`knowledge_map`, `misconceptions`, `study_log`, `learning_profile`) used as tutor context. The post-turn reflection (`updateKnowledgeFiles`) is capped (`REFLECTION_MAX_TOKENS`), timed out (`REFLECTION_TIMEOUT_MS`) and aborted by ChatTab when the next turn starts or the chat closes, so it never delays a reply on a CPU-only PC; a stopped one writes nothing.
- `src/lib/progress.ts` — subtopic mastery tracking and progress-context generation for the tutor.
- `src/lib/notebook.ts` — notebook RAG (chunk/embed/cosine search; with no embedder that can run, `searchNotesByWords` searches note titles and text with `notebook-words.ts`'s matcher, so the tutor still reads the notes) + `importTextAsNote` + `reindexCourseNotes`; a note that reads as a safety disclosure (`notebook-assistant.ts noteIsDisclosure`, with the learner's grade) is never embedded or returned by search, so the tutor never reads it (the catch-up `NotesTab` runs each time it opens: indexes any note with no current index entry, e.g. imported before the embedding model was pulled). `src/lib/notebook-links.ts` — pure `[[wiki link]]` / `#tag` parsing, resolution, tag index, vault-graph builder (note/folder/tag nodes), **backlinks + unlinked mentions, the heading outline, and the `[[` autocomplete prefix matcher**; the source of truth for `NotesTab.tsx` + `MarkdownEditor.tsx`. Tags are content-derived (no DB column); `#tags` are a note-free link primitive (click → filtered tag view, distinct graph node); missing `[[links]]` never auto-create. `src/lib/fuzzy.ts` — subsequence matching for the Ctrl/Cmd+O quick switcher. `src/lib/note-autosave.ts` — every note save `NotesTab` makes: autosave ~2 s after the last keystroke, a save on blur, switch, leaving the tab and window close (`App.tsx`), one write at a time, a failed save's words kept (docs/ARCHITECTURE.md "Notebook saves").
- `src/views/settings/` — the Settings view (tabbed left-rail shell + declarative section registry + primitives). See `src/views/settings/README.md`.
- `src/lib/store.ts` / `store-keys.ts` — settings persistence (plugin-store). `store-keys.ts` is the single source of truth for key names + the secret/import-allow-list (also consumed by `settings-io.ts`).
- `src/lib/models.ts` — model catalog + recommended-derived defaults (one source for the Settings pickers AND the store defaults; closes issue #2's drift).
- `src/lib/theme.ts` (+ `useTheme.ts`) — Light / Dark / Match my computer: `applyTheme`, `normalizeThemeChoice` (maps CRT-era stored ids), `resolveTheme`, `watchSystemTheme`; applied pre-paint in `main.tsx`.
- `src/lib/settings-schema.ts` / `settings-io.ts` — pure parse/validate for the settings export/import + the Tauri-side gather/apply. `version.ts` (`compareVersions` for the update check) and `text-match.ts` (search filter) are the other pure helpers.
- `src/lib/privacy.ts` — the one-time confirm before the learner's chats leave this computer (#293): picking OpenAI or Anthropic, or an Ollama model whose name ends in `cloud` (`isOllamaCloudModel`; Ollama forwards those to its own servers). `needsCloudNotice` / `modelNeedsCloudNotice` gate every pick path (provider buttons, chat and generation models in Settings, `ModelImport`'s commit) before anything is saved; Not now keeps the previous choice. Accepted confirms are stored per provider/kind under `cloud_notices_seen`, which a settings import can't write. The Checking model has its own confirm (`cloudNotice(feature, "checking")`: only the course topic and the course model's text go, the chat stays where it is) and its own mark (`checkingNoticeMark`, `needsCheckingNotice`), which never stands in for the chat confirm. `privacy-screens.test.ts` reads the screens' source to keep every pick path behind the gate.
- `src/views/` — other top-level views. `Home.tsx` is the learner's landing screen (Continue = the most recent course and its next step, a daily goal with today's minutes, course cards); `Dashboard.tsx` is the new-course flow behind its "Start a new course" button; `CourseView`, full-screen quiz / promotion-test. `src/lib/next-step.ts` is the one next-step ranking (shared by Home and the in-course Next step card); `src/lib/daily-goal.ts` the goal/minutes math. Both pure and tested.
- `src/components/` — shared widgets, including `terminal/*` primitives.
- `src-tauri/` — Rust backend, SQLite migrations, plugin config.

The pure modules above (`store-keys`, `learners`, `learner-pin`, `pin-pad`, `models`, `version`, `text-match`, `settings-schema`, `theme` helpers, `permissions/presets`, `notebook-links`, `note-autosave`, `fuzzy`, `db-resilience`, `plain-language`, `next-step`, `daily-goal`, `grade`, `speech`, `dictionary`, `dictionary-card`, `privacy`, `context-window`, `ollama-status`) are Tauri-free and unit-tested in `*.test.ts` next to them.

DB lives at `%APPDATA%/com.terrabytesolutions.openedu/openedu.db` on Windows. No per-course files — everything is in SQL.

---

## Curriculum architecture

Every course has **6 levels**:
- **L1–L5**: learning levels (LLM-generated syllabuses, each with 3–6 subtopics)
- **L6**: mastery exam (code-assembled from the outline's `mastery_exam` field — zero LLM calls)

Level values are integers. The earlier 0.5-increment scheme (0.0, 0.5, 1.0…5.0) is fully removed; legacy course rows with fractional `current_level` still exist but can't progress under the new promotion logic — they're effectively view-only.

Each L1–L5 syllabus is a two-stage generation:
1. **Topic list** — one structured call returns subtopic titles + level metadata
2. **Per-subtopic expansion** — one structured call per subtopic returns concepts + practice type

---

## The agent harness — what makes generation reliable

Verified working end to end on `gemma4:e4b` (local Ollama, ~4B effective at inference). That is the
smallest configuration verified end to end, not a floor anyone established; the harness alone has run
on `qwen3.5:0.8b` (see the top of this file). The lessons that stuck:

1. **Decompose, don't dump.** Research is 5 small structured sub-calls (`subject_overview`, `knowledge_domains`, `progression`, `obstacles`, `prerequisites`) code-assembled into the markdown brief downstream consumers slice. A single free-text dump was unreliable on e4b.

2. **Schema-enforced everywhere.** Provider-native enforcement (Ollama format-schema, OpenAI json_schema strict, Anthropic structured outputs via `output_config.format`, with a forced tool as the fallback) + local validator + repair-retry up to 2 times. See `callLLMStructured` in `llm.ts`. Ollama and Anthropic do not enforce `maxLength` while the model writes, so a reply whose only fault is an over-long string is trimmed at a sentence or word boundary (`trimOverlongStrings`, never at a numbered list's marker) instead of failing; B10 lost 19 of 20 Claude Haiku course builds to that. Quiz and test questions, lessons and Raise hand's stuck points opt out (`trimOverlong: false`) and get the repair prompt: a cut there can drop the asking sentence, or a worked example's last steps and answer.

3. **Auto-detected model tier.** `detectModelTier` reads Ollama `/api/show` parameter_size and maps to `tiny | small | medium | large`. Cloud models use a static name map. Tier drives:
   - Prompt compression (research snippet halved, older-levels ledger digest dropped)
   - Schema relaxation (`minLength` / `minItems` halved via `scaleSchemaMinima`)
   - Few-shot examples (worked example injected for outline + topic-list)
   - Per-call timeout (90–180s for Ollama, 45–90s for cloud)

4. **Name override for Matformer models.** `gemma3n:e4b` / `gemma4:e4b` report ~7–8B *actual* params via `/api/show` but behave like 4B at inference. `ollamaNameTierOverride` pattern-matches `e2b` / `e4b` suffixes and forces the correct tier. Without this, e4b mis-tiers as `medium` and hits a tight timeout.

5. **Preflight before pipeline.** Step 0 of course generation is a 1-shot probe (`preflightStructuredOutput`) asking the model to emit `{name, age}` matching a tiny schema. Fails fast on incompatible models so users don't burn 5–20 minutes on a doomed run. A cold Ollama model is loaded before it (and before every structured call and chat turn) by `warmOllamaModel` in `llm.ts`, under its own 5-minute budget, so the probe's 90 s times the answer, not the load (88 s for `gemma4:e2b` on a CPU-only 8 GB box). The app starts that load in the background once setup is ready.

6. **Checkpoint + resume.** `runGenerationPipeline` writes `courses.generation_state` after each step. On failure, the row stays in DB and the Sidebar shows an amber pulse badge — clicking resumes from the failed step. State values: `"researching" | "outlining" | "instructions" | "syllabus_L1".."syllabus_L6" | "completed"`. `null` = legacy or fully complete.

7. **Concept ledger.** Each generated level appends to a per-course ledger (`tutor_instructions[concept_ledger]`). Future levels' prompts include a snapshot so small models know what's already been covered. Tier-aware compaction: tiny/small tier sees only the most recent level, not the last two.

8. **Code-assemble what doesn't need an LLM.** L6 mastery is built directly from the outline. Zero LLM calls = perfect reliability for the final step.

---

## Critical DON'Ts

- **Don't modify a `tauri-plugin-sql` migration that's already shipped.** The plugin hashes each migration's SQL and refuses to re-apply if the text changed (error: "migration X was previously applied but has been modified"). Add a new migration version, or move the change into application code. Migrations 1–5 are now load-bearing.

- **Don't `deleteCourse` on pipeline error.** State is persisted; the user can resume. Only delete on explicit user action.

- **Don't reintroduce 0.5-increment levels.** Integers 1–6 only.

---

## Tauri specifics

- Window is frameless (`decorations: false` in `tauri.conf.json`), background `#FBFAF6` (the light `--bg`). Drag region is `data-tauri-drag-region` on the Titlebar center div.
  The Titlebar holds the only window controls, so it stays on screen over the full-screen quiz and level
  test (which sit below it, `top-8`), there without Settings or the learner menu: a learner can always
  close the window. Never hide it.
- Window controls (min / max / close) call `getCurrentWindow()` from `@tauri-apps/api/window`.
- API keys / model config persist via `@tauri-apps/plugin-store`.
- Capabilities in `src-tauri/capabilities/default.json` are `core`, `sql`, `dialog`, `store`, `updater`, `process`,
  and `http` (allow-listed to Ollama on loopback plus OpenAI / Anthropic / Tavily /
  api.github.com, and on auth.openai.com only the token endpoint and the signing keys, for the ChatGPT plan).
  **There is no `fs` and no `shell` capability.** `src-tauri/src/lib.rs` registers thirteen
  `#[tauri::command]`s. The first, `system_memory_bytes` in `system.rs`, returns total physical RAM (or
  null) so `store.ts` can default Ollama to `gemma4:e2b` below 16 GB and `gemma4:e4b` at or above it (threshold in `models.ts`)
  when the user has not picked a model, unless that one is not pulled and the other default is (so an
  upgrade never strands an install on a model it lacks); `navigator.deviceMemory` caps at 8 and cannot
  draw that line. e2b tiers as `tiny`, so `quiz-grading.ts` `runsVerifyPass` keeps the quiz verify pass
  on for both defaults; fresh questions get the content review instead (`content-review.ts`, see
  `docs/ARCHITECTURE.md`), which replaces the verify pass whenever a review model applies. The next five are offline setup (#275, [`docs/OFFLINE-KIT.md`](docs/OFFLINE-KIT.md)):
  `ollama_installed` and `ollama_installer_pick` in `ollama_setup.rs` (does Ollama's program exist; find its
  installer on a picked stick and show the folder as text, never run or open it), and `model_import_pick`,
  `model_import_start`, `model_import_cancel` in `model_import.rs` (Rust opens the folder picker, scans it
  read-only without entering symlinks/junctions, SHA-256s each file, checks free space, then pushes blobs to
  `http://127.0.0.1:11434` and calls `/api/create`; an import may name only files the scan listed). That
  Rust-side traffic is loopback-only by construction and does not go through the `http` allow-list. Pure
  halves: `src/lib/model-kit.ts`, `src/lib/ollama-guide.ts`. None of those five writes a file.
  The last three are the learner-data backup's file (`backup.rs`, docs/ARCHITECTURE.md "Power loss"):
  `backup_pick` opens the Save dialog from Rust, keeps the picked path and returns only `<picked>.partial`
  for `VACUUM INTO` to write (removing a `.partial` an earlier cut-short backup left); `backup_finish`
  flushes that file, checks its SQLite header's page count and size against its length, and only then
  renames it to the picked name; `backup_abandon` removes it after a failed copy. One backup at a time: a
  second `backup_pick` while one is being picked or saved is refused (`BUSY`) before any dialog opens, and
  Settings keeps the running backup's status in `backup-status.ts`, so leaving the section and coming back
  still shows "Backup saved". That rename is the only write to a place the user chose, and a copy cut short
  never carries a backup's name. `backup-file.ts` is the TS side. No command takes a path from the webview.
  Four more are "Continue with ChatGPT" (`chatgpt_signin.rs`, TS side `src/lib/chatgpt-plan/session.ts`):
  `chatgpt_signin_listen` binds a one-shot listener on 127.0.0.1 (port 1455 on the first sign-in, as
  OpenAI requires), `chatgpt_signin_wait` answers the browser's one `GET /auth/callback` and hands back its
  query string, `chatgpt_signin_cancel` drops it, and `chatgpt_signin_open` opens the system browser on an
  address only when it starts with `https://auth.openai.com/api/accounts/authorize?` and has nothing but
  URL-safe characters. That is the app's only way to open a browser.
  The Rust side is migrations, seven `.plugin()` calls (one is the navigation guard, `nav_guard.rs`), and those commands. There is no general folder-read
  command (the unused `corpus_*` commands, which trusted any path the webview sent to `corpus_grant`, were
  removed), so the only way a file's content enters is the notebook import (file picker or drag-and-drop),
  filtered to `.md,.markdown,.txt` and read via `File.text()` (`NotesTab.tsx`: `ingestFiles`, fed by the hidden file `<input>` and `handleDropOn`). Folder access
  for anything archive-shaped should follow `model_import.rs`: Rust opens the picker, the webview never
  names a path.
- Every string inlined with `dangerouslySetInnerHTML` (chat/lesson/resource markdown via
  `renderChatMarkdown`, which also typesets `math.render` results, library card SVGs) goes through `src/lib/sanitize-html.ts`
  (DOMPurify) first. Mermaid SVG is sanitized by Mermaid itself (`securityLevel: "strict"`). On top of
  DOMPurify's defaults it forbids `<style>`, `<form>`, form controls and `<base>`/`<meta>`/`<link>`; the
  only `<input>` allowed is GFM's disabled task-list checkbox. Inline `position` other than
  `relative`/`static` is stripped, so a reply can't lay a fixed/absolute overlay over the app. Nothing
  in the output may load from another host (#284): a `src`/`poster`/`background`, a non-link
  `href`/`xlink:href`, or a CSS `url()` in a style attribute, SVG attribute or card `<style>` that is not
  `data:`, `blob:` or same-origin is removed (the `<style>` whole); `srcset`, `image-set()`, `src()` and
  `@import` always are. `<a href>` stays: that is a navigation, not a load, and the next bullet keeps it in the app.
  Strict mode does not stop Mermaid loading from another host while it draws, so `drawableMermaid`
  (`src/lib/mermaid-source.ts`, `withoutRemoteLoads`) first takes that syntax out of the diagram source:
  directives and front-matter config, image shapes' `img`, sequence `properties`/`details`, label HTML
  tags that load, and lines whose CSS loads.
- A link never navigates the window away (the app's Titlebar, the only window controls, would go with it).
  `src/lib/link-guard.ts installLinkGuard`, mounted at the app root by `components/OutsideLinkNote.tsx` (keyed by the active learner, so Switch learner clears the note),
  cancels any click or middle-click on an `<a>` (HTML or SVG, so diagrams too) whose target is not a same-page
  `#anchor` or the page's own protocol + host, and shows the address in one line with a Copy button for a
  grown-up to open in a browser. A link to the app's own origin is cancelled too, with no note (`linkMayFollow`:
  the app has no pages, so it would only reload and lose the learner's place); only a same-page `#anchor` and an
  `<a download>` to one of the page's own `blob:` URLs (Settings › About's "Download .json") go through. The
  app opens no browser for a link (no opener or shell capability; the only browser it opens is OpenAI's
  sign-in page, `chatgpt_signin_open`). The backstop is
  `src-tauri/src/nav_guard.rs`, a plugin whose `on_navigation` cancels every top-level navigation that is not
  the app's origin (`tauri://localhost`, `http(s)://tauri.localhost`, and in a dev build only the `devUrl`).
  New windows (target=_blank, ctrl/shift/middle-click, `window.open`) never open: no `on_new_window` handler
  is set, and wry then marks WebView2's request handled with no window.

---

## Design system

Lives in `src/index.css`. The **Notebook** look: warm paper, navy ink, one blue accent, calm. Two modes,
light (default, the bare `:root`) and dark (`html[data-theme="dark"]`), plus "Match my computer". No
scanlines, glows, blinking carets, uppercase letter-spaced labels or monospace chrome. The variable names
are CRT-era (`--phosphor` = accent) and are kept so components didn't change; a later PR renames them.

| CSS var | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#FBFAF6` | `#0E1626` | Page background |
| `--panel` | `#FFFFFF` | `#16213A` | Cards, header bars |
| `--panel-lite` | `#F3F0E8` | `#1A2742` | Hover rows, subtle fills |
| `--panel-tint` | `#EEF3FB` | `#1B2A47` | Secondary tinted card |
| `--lcd` | `#F4F6FA` | `#0B1220` | Code blocks, readouts |
| `--rule` / `--rule-dim` | `#E8E4DA` / `#F0ECE3` | `#24324F` / `#1F2B44` | Borders |
| `--rule-strong` | `#C9D3E6` | `#2A3A5C` | Input and button outlines |
| `--ink` / `--ink-em` | `#1B2440` / `#0F1730` | `#E6ECF5` / `#FFFFFF` | Body text / emphasis |
| `--ink-dim` / `--ink-faint` | `#3D465E` / `#5E6577` | `#C3CEDD` / `#A3B1C6` | Secondary text / captions (all ≥ 4.5:1; don't add lighter greys) |
| `--phosphor` | `#1E3A8A` | `#5B9BFF` | Accent: links, primary buttons, active state |
| `--phosphor-bright` | `#172C6B` | `#7FB0FF` | Accent hover / pressed |
| `--phosphor-dim` | `#E4EBF8` | `#1F2D4B` | Accent tint: selected nav pill, progress track |
| `--on-accent` | `#FFFFFF` | `#0B1220` | Text on a filled accent or filled status colour |
| `--danger` / `--danger-tint` | `#B42318` / `#FDECEA` | `#FF8A80` / `#3A1F26` | Errors, destructive actions |
| `--success` / `--success-tint` | `#146C43` / `#E3F5EC` | `#6FD6A0` / `#15332A` | Correct, done, connected |
| `--warning` / `--warning-tint` | `#8A4B00` / `#FDF0DD` | `#F5C26B` / `#3A2E17` | Caution, partial, health notices |

Status colours are Tailwind colours too (`text-danger`, `bg-success-tint`, `border-warning/30`). Don't use
Tailwind's `red-*`/`emerald-*`/`amber-*` shades: they were tuned for a black screen and fail contrast on
paper. Canvas and Mermaid can't read CSS vars, so `NotesTab` (graph) and `MermaidBlock` carry per-mode hex
copies of these tokens; change them together.

Shape: cards 20px radius (`--radius-card`), inputs and small surfaces 12px (`--radius-control`), buttons
are 44px-tall pills, 1px `--rule` borders, `--shadow-soft` at most. Key classes: `.window`, `.btn`,
`.btn-primary`, `.cf-input`, `.lcd`, `.tag`, `.glow-line` (a short accent bar now), `.readout-val`,
`.note-prose`.

Fonts: Lexend for display, body and UI chrome (chosen for reading comprehension; variable weight).
`--font-mono` is the CRT-era name for the chrome font and resolves to Lexend too, so the `font-mono`
utility is NOT monospace. Code uses `--font-lcd` (IBM Plex Mono): the `font-lcd` utility, `code`/`pre`
inside `.lcd`, and `.note-prose code`/`pre`. Inter is the sans fallback. Learner-facing copy is plain
English (`src/lib/plain-language.ts` turns pipeline/tool ids into sentences); status and body text is 14 px
or larger; a `:focus-visible` ring is global (`index.css`). The app chrome is OpenEdu's alone; TerraByte
appears only in the Settings › About credit.

A browsable version of the same system lives in `design/` — `npm run design` builds self-contained HTML
cards that get pushed to Claude Design, which then generates new work using these colours, type, and
components. `design/authored/` is committed; `design/dist/` is generated and gitignored.

Two traps this codebase has already hit, both documented in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md):
**derived tokens don't re-resolve** when `data-theme` is scoped to a descendant instead of `<html>`, and
**Tailwind utilities lose to unlayered CSS**, so `class="btn-primary text-white"` renders the accent
rather than white.
