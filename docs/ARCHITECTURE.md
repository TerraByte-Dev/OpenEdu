# Architecture

A tour of how OpenEdu is built, for contributors. The [README](../README.md) covers what it is and how
to use it; [CONTRIBUTING](../CONTRIBUTING.md) covers the dev workflow. This document is the "why it's
shaped this way."

## At a glance

OpenEdu is a **Tauri v2** desktop app: a **React 19 + TypeScript** frontend over a small **Rust** backend,
with **SQLite** for all persistence. It is **local-first and bring-your-own-key** — the tutor runs on a
local [Ollama](https://ollama.com/) model by default, with OpenAI and Anthropic as drop-in alternates.
The guiding constraint is **reliability on small models**. The smallest one verified end to end
(generation + tutoring) is `gemma4:e4b` (~4B effective at inference, 9.6GB on disk). The harness also
runs on `qwen3.5:0.8b` (1.0GB, with `think: false`), but its tutoring failed the held-out RAG eval
(`src/lib/eval/results/2026-11-06-heldout-dev.md`); smaller
models are untested rather than ruled out, and no hardware floor has been measured. Everything follows
from that constraint: everything the model produces is schema-enforced and validated.

## Data & storage

All state lives in **one SQLite database** — no per-course files:

```
%APPDATA%/com.terrabytesolutions.openedu/openedu.db   (Windows)
```

Tables: `courses`, `syllabuses`, `tutor_instructions`, `notes`, `notebook_folders`,
`notebook_documents` / `chunks` / `embeddings`, `chat_messages`, `quiz_questions`, `quiz_attempts`,
`user_progress`, `lessons`, `lesson_checks`, `flashcards`, `learners`, and the tables kept from removed features (below). The schema evolves through **append-only versioned migrations** (`tauri-plugin-sql`, in
`src-tauri/`). The plugin hashes each migration's SQL — **never edit a shipped migration**; add a new
version, or move the change into application code. API keys and app settings persist separately via
`@tauri-apps/plugin-store`.

**Power loss.** `getDb()` switches the file to WAL on open (`PRAGMA journal_mode=WAL`; the mode is stored
in the file, so it covers every pooled connection). Other connection settings come from sqlx on every
connection: `foreign_keys=ON`, `busy_timeout` 5 s, and `synchronous` left at SQLite's default, FULL, which
keeps each commit durable in WAL mode. Per-connection PRAGMAs sent from JS are not reliable: the plugin's
sqlx pool holds up to 10 connections and recycles them. At boot `checkDatabaseHealth()` runs
`PRAGMA quick_check` and the app shows a plain-words warning if it reports damage. **Settings → Learner
data** writes a full copy with `VACUUM INTO` through the sql plugin (no `fs` capability) and explains how to
restore it by hand. `VACUUM INTO` writes straight to the path it is given and does not flush it, so a
shutdown or power cut part way used to leave a cut-short file under the newest backup's name. Now Rust
opens the Save dialog (`src-tauri/src/backup.rs backup_pick`) and gives the webview only `<picked>.partial`
to copy into; `backup_finish` flushes it, checks the SQLite header's page count and page size against the
file's length, and only then renames it to the picked name (replacing a file there, which the dialog
already asked about); a failed copy is removed (`backup_abandon`). One backup runs at a time: Rust keeps
one picked path, so a second `backup_pick` while a backup is being picked or saved (Settings left and come
back to mid-copy) is refused before any dialog opens, and Settings says to wait for "Backup saved". The
backup's progress and outcome are kept outside the section (`src/lib/backup-status.ts`), because Settings
mounts only the open section: coming back mid-copy shows "Saving backup…" and then "Backup saved", and the
button stays off until the copy is done. A cut-short copy keeps the `.partial`
name, which never ends in `.db`. Settings asks the user to wait for "Backup saved" before shutting down or
unplugging the stick. The logic is in `src/lib/db-resilience.ts` (pure, tested).
The backup is the whole database, so each learner's PIN hash (`learners.pin_hash`) is in it: restoring brings
back the PINs of the backup's day. Settings are in the plugin store's own file, so a restore leaves them as
they are. The restore steps (shown in Settings › Learner data) say so (`db-resilience.ts RESTORE_PIN_NOTE`), and the
learner menu's PIN screen suggests a new backup (`PIN_BACKUP_NOTE`), because a forgotten PIN cannot be
recovered.

**A full disk.** A write that fails because the disk is full (SQLite's `(code: 13) database or disk is
full`, or the OS's own words) is said plainly: `plain-language.ts friendlyError` gives "This computer is out
of space…" for a course build, a lesson or a saved tutor reply, instead of "try again in a moment". The
learner's chat message is saved before anything is sent, so one that can't be saved is not sent: its words
go back in the box and the chat says so (`messageNotSaved`). A note that can't be saved says so under its
title, names it (`noteNotSaved`) and offers Save again; its words stay in the editor, and the app won't open
another note over them until a save works (`note-autosave.ts`, below). Tested on a real SQLite capped at its
size (`disk-full.test.ts`, and `notes-save-error.test.ts` in the real Notebook). Ported from TerraTutor #232
and #235.

**Notebook saves.** A note saves itself about 2 seconds after the learner stops typing
(`note-autosave.ts AUTOSAVE_DELAY_MS`), and again when the editor loses focus, another note opens, the
Notes tab is left (removing a focused editor fires no blur) and the window closes (`App.tsx`
`onCloseRequested` awaits `savePendingEdits`, at most 3 s, before unloading models). So Alt+F4, a crash or
a power cut loses at most the last few seconds of typing. One write runs at a time, the same words are
never written twice, and words typed while a save is on its way are saved after it. A save that fails keeps
its words in the saver for the app session, so reopening the note brings them back. A note is re-indexed
for search when the learner leaves it, not on every autosave (each index re-embeds the whole note). Tested
in `note-autosave.test.ts`, on a full SQLite in `disk-full.test.ts`, and in the real Notebook in
`notes-save-error.test.ts`. Ported from TerraTutor #235.

**A migration that fails.** tauri-plugin-sql 2.3.2 (`commands.rs load`) takes the database's migration
list out before it migrates and does not put it back when migrating fails, so a second `Database.load` in
the same process opens the old schema with nothing applied. `getDb()` retries any other failed open on
the next call, but keeps a migration failure (`db-resilience.ts isMigrationError`, sqlx's error text) for
the session: every later call gets the same error, and the startup screen (`StartupFailed.tsx`) says the
update did not finish, to close the app and open it again, then to restore a backup if it fails again,
with the error text and the restore steps, and no Try again. The next launch is a new process and runs the
migrations again. `db-open.test.ts` covers it through the real `getDb`.

**One learner (migration 13).** OpenEdu is a solo-learner app. Each course carries a `learner_id`, and
every other table hangs off `courses(id)`, so scoping courses scopes everything. `db.ts` holds the active
learner: `getCourses` lists only that learner's courses, `createCourse` stamps them, and `getCourse`
refuses another learner's course (the guard is `canAccessCourse` in `learners.ts`). Migration 13 creates
one default learner and gives it every existing course; one learner with no PIN means no picker, so a new
install, and any install that never added a learner, opens straight into that learner. The app never
adds a learner. Store keys that remember one learner (the tour flag, the daily goal, read-aloud) go
through `learnerStoreKey` in `store-keys.ts`; the default learner keeps the bare key.

**Installs with several learners.** Earlier versions could add learners (learner profiles, then a class
or school mode with a teacher PIN). Those installs keep every learner and every course. At launch
`App.tsx` runs `learners.ts autoPickLearner`: one learner with no PIN goes straight in; anything else
shows the picker (`LearnerPicker.tsx`), which lists every learner whatever their old group, and a learner
with a PIN (`needsPin`) is entered only after `PinScreen` verifies it (PBKDF2-SHA256, `learner-pin.ts`).
On the keyboard, digits and Backspace type on the pad and Enter opens, except that Enter on a focused
button (a pad key, C, Delete, Back, Open) is only that button's press (`pin-pad.ts`). A click or tap on a
pad key does not move focus onto it, so Enter after clicking the digits still opens.
That keeps learners out of each other's courses; it does not protect the database file. The titlebar
chip opens the signed-in learner's menu; `learners.ts learnerMenuActions` decides what it offers. Every
learner can switch, rename themselves, and change or remove a PIN they already have (typing it first).
Adding a first PIN and deleting yourself (while another learner is left, so a family install can come
down to one learner and then opens like any solo install) are offered only where the old
`app_config usage_mode` is not `class` or `school`: there a teacher set the learners up and nobody can
undo either any more. `db.ts getLegacyUsageMode` reads that row and nothing writes or deletes it. A
forgotten learner PIN cannot be cleared inside OpenEdu: that learner's courses stay in the file and in
every backup but can't be opened in OpenEdu (PIN resets are a TerraTutor feature).
`db-learners.test.ts` runs a class-mode database from migration 19 through these paths: every course
reachable, the PIN learner only with their PIN, the old teacher PIN opening nobody, no learner offered
delete or a new PIN (a Just me install still is), and no row changed but `last_active_at`. A data file
with no learner at all (only by hand) shows an explanation and the restore steps instead of an empty
picker. If the learner list cannot be read at launch, a
full screen says so and shows the restore steps.

**Grade (migration 15).** Each learner has `learners.grade`: 0 for kindergarten, 1-12, or NULL for not
set (every learner from before it). It is set in Settings › Name & grade for the signed-in learner, beside their name. That section
has no PIN control: a solo learner has nobody to keep out, and no reset exists. `grade.ts`
decides everything from the band (K-2, 3-5, 6-8, 9-12) in code:
`readingLevelLayer` is one `## Reading level` section that `buildSystemPrompt` puts just before the output
rules, and it is nothing when no grade is set, so that prompt is byte-identical to the one before grades
(`kernel/systemPrompt-master.test.ts` pins it against a fixture). K-2 learners get larger chat text
(`.chat-text-large` in `index.css`) and replies that read themselves aloud, a per-learner store choice
that defaults to on. Every tutor reply has a speaker button: `speech.ts` turns the saved markdown into
plain words (the same marked + math tokenizer the chat renders with; LaTeX read as words, a code block as
"Code") and picks an on-device voice, and `useReadAloud.ts` plays it through `speechSynthesis`, one reply
at a time, so it works offline with the Windows voices. Lessons, quizzes and level tests have the same
speaker button for every learner (`components/ReadAloudButton.tsx`): the lesson reader's reads the lesson,
a question's reads the question and, for multiple choice and true/false, its choices
(`speech.ts questionSpeech`; a fill-in blank is read as "blank"), never the answer key. Each row of a
quiz's or level test's results has one too, which reads the question, the answer and key when the row
shows them, and the explanation (`speech.ts resultSpeech`; never the grader's feedback, and never the
child's words on a row that shows the safety notice), and a flashcard in Review has one beside its front
and, once shown, its back. Nothing there reads itself. K-2 also gets the larger text there: the lesson at
1.25rem (`.lesson-text-large`), the question at 1.5rem with its answers, inputs and feedback at 1.25rem and
1.125rem (`QuestionRenderer`, from the `grade` it already takes for the safety notice), the results rows
at the same 1.25rem and 1.125rem, and a flashcard's front, back and grade buttons larger in Review, from
the learner's grade passed down from `App`.

In the chat, a question card (`ask_user.question`, and the buttons for choices a reply wrote as a list)
and the Allow / Don't allow card before a tool that asks are `.chat-msg` too, so K-2 gets them at the
chat's size with their buttons at 1.125rem (`.chat-choice`), and each has a speaker button that reads
the question and every button's label (`speech.ts chatCardSpeech`; the question card's button reads its
question even when only the reply above shows it). A card holds the turn open, so the reply above it is
not saved, or read, until the child answers. With auto read-aloud on, each card reads itself as it
appears, after the text streamed before it that was not read yet, and stops when it is answered; the
saved reply then reads on from where the cards left off (`unreadText`), or whole if it changed after it
streamed. When the learner's message is a safety disclosure (`isSafetyDisclosure` with the learner's
grade), the notice shown under it (`SAFETY_NOTICE`, with 911 and the hotline numbers) is read first, in
the same utterance as the turn's first card or its reply, so the reply starting never cuts it off
(`speech.ts turnNotice`, `speechAfterNotice`; ported from TerraTutor #227). A turn that ends with neither
spoken (the tutor's instructions unreadable, the turn failing, stopped or stalled) reads the notice on its
own, once (TerraTutor #234; `components/chat-notice-read.test.ts`).

**Tables kept from removed features.** The family, class and school features (usage modes, the teacher
view and its CSV, learner groups, the K-1 early-learner screens and the learning record) now live only
in TerraTutor, a separate commercial edition by TerraByte Solutions. Their migrations stay exactly as
shipped, and so do their tables and rows: `app_config` (`usage_mode`, the teacher PIN,
`record_capture_since`, `record_saved_through`), `learner_groups` and `learners.group_id` (14),
`early_attempts` (16-17), `learner_days`, `learners.record_voice` / `record_year_start` and
`courses.subject` (18) and `monthly_records` (19). OpenEdu no longer reads or writes them, except that
deleting a learner still removes their rows (ON DELETE CASCADE). Migration 18's other columns ride on
what the learner does, so OpenEdu keeps writing them: `quiz_questions.graded_by` (also read by the
review pool and the accuracy heatmap, which leave out a timed-out test's unanswered questions),
`quiz_attempts.passed` / `review_score`, `flashcard_reviews`, `subtopic_events` and `notes.origin`. Each
is one insert or one more column beside a write the app makes anyway, and it keeps a learner's history
complete if they later take their data elsewhere. Counted active minutes (`learner_days`) are no longer
written: they came from a once-a-minute timer whose only reader was the learning record.

## Repo layout

| Path | What lives there |
|---|---|
| `src/lib/` | The non-UI core (see below). The Tauri-free modules have `*.test.ts` next to them. |
| `src/components/` | Shared widgets (chat, notebook editor + graph, markdown/math/diagram blocks). |
| `src/views/` | Top-level views (Home, the learner's landing screen; Dashboard, the new-course flow behind its "Start a new course" button; CourseView; Settings; full-screen quiz / promotion test). |
| `src/skills/` | Built-in tutor **skill** bundles (`*.md` with frontmatter) — loaded at runtime. |
| `public/library/` | The bundled, offline **Library** (curated K-12 reference cards + assets + `index.json`). |
| `src-tauri/` | Rust backend, SQLite migrations, capabilities, bundler + updater config. |
| `docs/` | This doc + README assets. |

## The core (`src/lib/`)

- **`curriculum.ts`** — the generation pipeline (entry point `runGenerationPipeline`). See below.
- **`llm.ts`** — the provider abstraction (Ollama / OpenAI / Anthropic): streaming chat, schema-enforced
  structured output (`callLLMStructured`), embeddings, model-tier detection, and a preflight probe.
- **`db.ts`** — SQLite CRUD for every table, plus the WAL switch, boot health check and backup.
  `db-resilience.ts` holds their pure logic.
- **`knowledge.ts` / `progress.ts`** — persistent per-course knowledge files and subtopic mastery tracking;
  both feed context back into the tutor. The post-turn reflection (`updateKnowledgeFiles`) is capped at
  `REFLECTION_MAX_TOKENS`, dropped after `REFLECTION_TIMEOUT_MS`, and stopped by ChatTab when the next turn
  starts or the chat closes, so on a CPU-only PC, where Ollama answers one request at a time, it never holds
  the learner's next reply; a stopped one writes nothing. Every study log writer appends the newest line
  at the end, and the tutor's prompt shows the newest whole lines that fit the study log's 200 characters
  (`getKnowledgeSummary`), never the oldest (TerraTutor #232).
- **`quiz.ts` / `quiz-grading.ts` / `quiz-review.ts`** — quiz & promotion-test generation (schema-enforced,
  topped up to a target count, with answer↔explanation self-consistency checks that also read clock
  times, money and fractions, read an equation option by its result and skip a method key ("Subtract 7 from
  both sides"), rejection of explanations that correct themselves and of repeated options (the same
  option once case, a label, quotes, spacing and a closing period are set aside, so "Hello!"/"Hello.", "a
  apple"/"an apple" and "ice-cream"/"ice cream" stay apart for English questions, and "Hello."/"hello."
  when the stem is about capitals, "capital letter", "capitalized", "start with a capital", "uppercase",
  "proper noun", `ABOUT_CAPITALS`; Fable's decision for TerraTutor #252: "The Normal Force."/"the normal
  force" from a generation audit is still caught, so a capitals question whose stem doesn't say so is
  sent back for a rewrite; or the same number
  written the same way, "0.5"/"0.50", "1,000"/"1000", `duplicateOptionPair`) and of an option that is the
  key's number written another way ("0.5", "one half", "2/4" or "50%" beside the key "1/2", "seven" beside
  "7"; `optionEqualToKey`); neither number check applies when the stem asks how a number is written ("as a
  decimal", "simplest form", "nearest hundredth", "with a comma", "denominator", "which word",
  "ordinal", "spelled", "hyphen", "article"), the first not when the stem names both options ("Which is greater: 0.5 or 0.50?"),
  and the second not for an option that differs from the key only in "a" against "an" ("a
  eighth"/"an eighth"; "twenty one" beside "twenty-one", or "half" beside "a half", is caught unless the
  stem asks about spelling, writing, hyphens or articles), so a learner who picks the other right option is never marked wrong (ported from TerraTutor
  #251 and #252; two options that state different true facts are left to the content review's "unanswerable"
  verdict), near-duplicate dedupe, letter references in explanations renamed after the option shuffle, and an
  independent verify pass on capable tiers) and the end-of-test batched grader (deterministic match first,
  one call on a local model for the rest; see Content review › Grading and the study plan stay local).
  The `-grading` / `-review` helpers are pure and unit-tested. A multiple-choice key is set to the option
  it names as that option is written (`quiz-grading.ts alignKeyToOption`: a letter key, a key without the
  option's label, or one in other letter case, "mitochondria" for "B) Mitochondria"; a key whose own
  text starts like a label, "C. S. Lewis", is tried as written too), because the quiz marks the picked
  option right only when it is the key string; a key no single option matches is rejected. The study
  quiz's review pool (`db.ts getReviewPoolQuestions`, about a fifth of a quiz) is the course's missed
  questions, newest first; a miss leaves it once the same question (trimmed, any ASCII letter case) is
  answered right after it in that course, by the key, the model or the learner's own mark (never an
  answer nothing checked, `graded_by` `'fallback'`, a safety disclosure included; TerraTutor #215), and a
  later miss puts it back. A pool question that asks what one already re-posed asks, in other words
  (`quiz-review.ts pickReview`, `isNearDuplicate` below, with the same numbers in the same order, so "is
  3/8 more than 1/2?" and "is 1/8 more than 1/2?" are both re-posed), or that asks for the same stated
  answer (`sameStatedAnswer`: keys `sameAnswer` counts as one, each of at least 4 content words, stems
  with the same numbers and negations sharing at least 2 asked words, so "true of mitosis" / "not true of
  meiosis" with one key are both re-posed; TerraTutor live test part 11: "All cells arise from
  pre-existing cells." / "Cells arise only from pre-existing cells." on stems sharing only "Cell
  Theory"; a short key such as "Abraham Lincoln" answers many questions and never counts; ported from
  TerraTutor #271), is skipped for the next one in the pool (TerraTutor live test part 10 re-posed two
  such misses in one quiz; ported from TerraTutor #269). A
  fresh question that repeats a re-posed one, exactly or nearly (`isNearDuplicate`: a
  stem that overlaps the other's by `NEAR_DUPLICATE_OVERLAP` and the same key, or two short-answer or
  fill-in-the-blank keys in words that share a content word (not a pronoun: "she is kind" / "she is unkind",
  "she herself is kind"), with the same numbers in the same order and the
  same last clause word for word, so only the setup differs; TerraTutor #259; or the same question
  reworded with its key reworded too, `isRewordedRepeat`: neither key routine nor a fill-in-the-blank's,
  one stem's asked words, its content words less question framing such as "best describes", "main",
  "primary role", folded to the singular where that is safe (`foldPlural`: "volcanic arcs" / "the
  volcanic arc", never "gas" or "process"; TerraTutor live test part 10), all inside the other's and at
  least half the two shared, the same negations ("isn't" and "doesn't" read as "not") and numbers, and
  keys that share half the shorter one's content words and at least 2 of them (or at least 4, whatever
  the share, when neither stem adds an asked word to the other and both ask them in the same order, so "a
  solid change into a liquid" / "a liquid change into a solid" stay apart), but not all of them in another order or with another symbol, so "high silica" /
  "low silica", "ion" / "atom", "evaporation" / "condensation", "Covalent bond" / "Ionic bond" after a
  stem that adds "that transfer electrons", and "describes" / "doesn't describe" stay apart; with keys
  that differ, the longer stem adds no qualifier (`addsQualifier`: every word it adds is
  `ADDED_FILLER_WORDS`, such as "within" or "defining", or in an "and ..." it ends with whose words the
  shorter stem has none of and that says no where, when or under what condition, `QUALIFIER_LINKS` such
  as "in", "without", "during"), so "the tides" / "the highest tides", "a front" / "a cold front",
  "Igneous rock" / "Intrusive igneous rock" (merged as borderline before), "plants and animals need to
  live" / "... in the desert" (OpenEdu #407's review; ported from TerraTutor #267) and "cactus plants need
  to live" / "... to live and grow without water in the desert" (OpenEdu #408's review; ported from
  TerraTutor #269) stay apart too; TerraTutor
  live test part 9 issue 2, bars measured on `src/lib/__fixtures__/near-repeat-pairs.json`; keys compared
  as `keyForm` reads them, without a leading article or punctuation other than the apostrophe (a numeric
  key, below, loses only end punctuation; a longer key keeps a minus before a number and a decimal point,
  so "-5 degrees at the summit" is not "5 degrees ..."), so "it's" / "its" stay apart, with symbols kept,
  so "<" / ">" and "Na+" / "Na" stay apart, a hyphen that ends a word, before a space, punctuation, a
  quote or the end, read as a minus sign, so "Cl-" / "Cl" and "Cl-, Na+" / "Cl, Na+" stay apart too, and
  a key that is only punctuation is never blank; TerraTutor #263, #264, #265; OpenEdu #405; two keys that
  differ only by a leading "to" before 3 or more words are one only on stems with the same words but for
  question framing, and as a reworded repeat, so "To separate the cell's interior ..." / "Separate ..."
  after "The primary role / function of the cell membrane ..." is one, TerraTutor live test part 11, and
  "My mom made me ___" / "My mom wants me ___", "Let her ___" / "Tell her ___" are two; TerraTutor #271;
  or the same numeric key, a number or fraction standing on its own, read straight off both stems: every
  number of the key is a number of each stem, with the same arithmetic, negations and words that ask for
  the rest of a whole (`sameNumericKey`: "8 equal vertical strips ... 3 shaded" / "8 equal parts ... 3
  shaded", both 3/8, and "a circle is divided into 12 equal sectors ... 5 shaded" / "a pizza is cut into 12
  equal slices ... eats 5", both 5/12, TerraTutor live test part 12 issues 4 and 5, ported from TerraTutor
  #274). Stems whose numbers are neither inside the other's (1/2 from "2 of 4" and from "1 of 2"), stems
  that both name arithmetic and not the same, through one closed table of signs and words ("4 × 1" / "4 ÷
  1", "4 x 1" / "4 / 1"; "divided" only in "divided by"), and a part and the rest of a half on numbers read
  off both ("4 of 8 shaded, what fraction is shaded?" / "... uncolored?") stay two. Any other pair on one
  numeric key goes on to the overlap rule, as before: a stem with no number, a key the stems do not name
  ("2 + 2" / "2 plus 2", 4; a perimeter and an area, 16), a negation in one stem only. Numeric keys that
  differ only in spacing ("2:45" / "2 : 45") are one key there too. It also decides the review pool's twins
  and the last quiz's rewordings), is dropped and topped up (`GenPlan.avoid`), so a quiz never asks the same thing twice; a level test's
  review section is kept apart from its current section the same way. A quiz, or one level-test section,
  takes at most `SAME_KEY_CAP` (2) questions with one `sameKeyForm` key, the quiz's re-posed ones
  counted (`GenPlan.sameQuiz`). Two keys of 2 or more words are one when they are the same words in the
  same order once folded to the singular and, with at least 4 other words, without "all" or an "only"
  after the first word (`sameAnswer`: "All cells arise from pre-existing cells." / "Cells arise only from
  pre-existing cells.", TerraTutor live test part 10), so "inner core" / "outer core", "liquid water
  turning into water vapor" / "water vapor turning into liquid water", "Only plants" / "All plants" and
  the one-word "sings" / "sing" stay two. Two keys that name one answer with different explaining tails
  are one too (`sameKeyHead`, through `sameCapKey`; ported from TerraTutor #271): each key cut before a
  cause word (`KEY_TAIL_CAUSES`, such as "resulting", "due", "caused", "leading"), or after a comma, ";",
  ":" or dash followed by a relative word (`KEY_TAIL_RELATIVES`: "where", "which", "that", "when",
  "while"), and the heads' content words the same, at least 2 of them, with the same negations and numbers,
  and, when both whole keys have numbers (tails too; "one" not counted), the same ones ("The Joule-Thomson
  effect" / "The Joule-Thomson effect, where a gas expands ...", TerraTutor live test part 11; "Cell
  division, which makes 2 cells" / "... 4 cells" stay two, "Cell division" / "Cell division, which makes
  two new cells" are one); when both keys have a tail and one was cut on a cause word, the tails must also
  share half the shorter one's content words, a link word such as "by", "from" or a particle ("off",
  "out", "up", "down", "away") not counted, since such a tail is often the answer ("Soil erosion caused by
  wind" / "... by water" and "Green plants giving off oxygen" / "... off carbon dioxide" stay two,
  "Decompression melting due to the reduction in pressure" / "... resulting from the reduction ..." are
  one; this repo's #410 take-back, ported from TerraTutor #272, for the last two pairs). A bracket or any other comma cuts nothing ("Cellular respiration (aerobic)" /
  "(anaerobic)", "Plate boundaries, converging" / "diverging", "Igneous rock, metamorphic rock"), nor does
  "that" without a comma, which narrows the name; a key that only contains or starts with a shorter one is
  not folded ("Cell membrane" / "Cell wall before the cell membrane"). A routine key is not counted:
  true/false, a matching question's, a number,
  fraction, time, money or expression (a number standing on its own with at most two words, "5 cm", "x =
  4"; not a key that only contains a digit, "The percentage of silica (SiO2) content", TerraTutor live
  test part 9 issue 1), and a classification's pick, which the stem names itself ("Is 8 *even* or
  odd?") or a multiple-choice question offers from 3 or fewer options. More are set aside and the top-up
  asks again (TerraTutor live test part 8 issue 2, part 7 issue 3; ported from TerraTutor #263).
  `quiz.ts fillSetAside` uses them only below the section's minimum (the quiz's `QUIZ_FLOOR` less its
  re-posed questions; a level test's current section `TEST_FLOOR` less a full review section, topped up
  again from its set-aside ones when the review section comes up short), ahead of repeats of earlier
  quizzes. The re-posed missed questions
  repeat across quizzes on purpose. Fresh ones are kept apart from the last quizzes on the level
  (`db.ts getRecentQuizQuestions`, the newest `RECENT_QUESTIONS` answered rows, `GenPlan.earlier`; ported
  from TerraTutor #251): a local model's prompt lists that subtopic's earlier questions to avoid (a cloud
  model is sent none of them, lane 1), and a fresh question that repeats one, exactly or nearly, is set
  aside and used only when the quiz would otherwise come up short, never when it repeats the last quiz on
  the level (`repeatsLastQuiz`, by the rows' `attempt_id`; TerraTutor live test part 9 issue 3: a short
  quiz 2 was filled with quiz 1's question word for word); a missed one comes back through the review
  pool instead, as it was asked. Both sides are read as what they ask
  (`quiz-grading.ts askedText`: a fill-in-the-blank's sentence, a matching question's left items), so two
  questions that share only "Fill in the blank." or "Match each word to its meaning." are not repeats. A
  fill-in-the-blank question is
  shown to the learner as its `blank_position` sentence, and its `question_text` can be only "Fill in
  the blank.", so the content review, the verify pass and the grader get that sentence too
  (`quiz-grading.ts questionWithSentence`). A drag-to-match question with the same left or right item
  twice is rejected by `validateQuizBatch` (`repeatedMatchSide`), so it is rewritten or dropped and
  never re-posed from the pool: the screen pairs items by their text, one left to each right, so such a
  question could never be submitted and the quiz or test never finished. Its answer is stored as JSON
  and its `correct_answer` is only the prompt's "See matching_pairs" placeholder, so the answered
  question, both results screens and their read-aloud show both as pairs ("Frog → Amphibian", read
  "Frog goes with Amphibian"; `quiz-grading.ts answerShown` / `keyShown`), and a level test's stored rows
  carry `matching_pairs` for that (`getLevelTestRows`). In Review, a flashcard graded Again is due at once and comes back at the end of the
  same session (`srs.ts requeueIfDue`), and when a grade or a delete empties the queue the due cards are
  read again, so "Nothing is due right now" shows only when nothing is.
- **`content-review.ts`** — the content review of generated lessons and questions. See below.
- **`notebook.ts` / `notebook-links.ts`** — the notebook layer (retrieval + linking). See below.
- **`kernel/`, `tools/`, `skills/`, `permissions/`** — the tutoring runtime. See below.
- **`daily-goal.ts`** — Home's daily goal: minutes a day and today's count, on the learner's local day.
  App adds one minute per minute the window is visible with a learner in, on the learner's own screens
  (`countsTowardGoal`): a minute in Settings is a grown-up's and never counts (click test 2026-11-14).
  The learner picker and its PIN screen never count either: no timer runs without an active learner.
- **`ai-notice.ts` / `break-reminder.ts`** — the AI disclosure and the break reminder, and what the
  grown-up and the learner are told about whether a lesson was checked. See "AI disclosure and the break
  reminder" and "Whether a lesson was checked" below.
- **`store.ts` / `store-keys.ts` / `models.ts` / `theme.ts` / `settings-schema.ts`** — settings, the model
  catalog, the Light / Dark / Match my computer switch, and pure import/export helpers. `store-keys.ts` is the single source of
  truth for setting keys + the secret/import allow-list.
  The generation and chat models are stored **per provider** (`modelStoreKey`: `gen_model_ollama`,
  `chat_model_anthropic`, …), so a pick made on one provider never overwrites another's, and switching
  back finds that provider's own pick (with none, its default). Versions before that kept one
  `gen_model` and one `chat_model` for all three providers. The first model read or write moves each
  such value to the provider it belongs to and deletes the old key (`store.ts` `migrateLegacyModelKeys`,
  `store-keys.ts` `legacyModelKeyMoves`); a settings file that still has them imports the same way
  (`importableSettings`). A value goes to OpenAI or Anthropic only when it is exactly an id OpenEdu
  offered there (catalog, `CLOUD_SHUTDOWNS`, `FORMER_CLOUD_MODELS`; `models.ts` `legacyModelOwner`),
  otherwise to Ollama: a local model imported from a folder can be named `gpt-2` or
  `claude-3.7-…-gemma3`, and no name rule tells it from a cloud id. The only name rule left is the last
  guard, `isOllamaTag`: a `name:tag` is never sent to a cloud API.

The pure, Tauri-free modules (`store-keys`, `models`, `version`, `text-match`, `settings-schema`,
`theme` helpers, `permissions/presets`, `notebook-links`, `quiz-grading`, `quiz-review`, `mastery`, …) are
unit-tested with Vitest.

## The generation pipeline (`curriculum.ts`)

Every course has **6 levels**: L1–L5 are LLM-generated syllabuses (3–6 subtopics each); **L6 is a mastery
exam assembled directly from the outline with zero LLM calls**. The pipeline is
**research → outline → tutor instructions → six syllabuses**, and the lessons that make it reliable on a
4B model are baked in:

1. **Decompose, don't dump.** Research is five small structured sub-calls, code-assembled into a brief —
   a single free-text dump was unreliable on small models.
2. **Schema-enforced everywhere.** Provider-native enforcement + a local validator + repair-retry.
   On Anthropic that is structured outputs (`output_config.format`, `callAnthropicStructured`), not a
   forced tool: Claude Sonnet 5.5, Opus 5.5 and Fable 5.2 answer a forced `tool_choice` with a 400, and
   all four current models accept structured outputs (TerraTutor B10 round 2's probe; real calls on
   2026-11-14 through preflight, research, outline, syllabus, lesson, quiz and review all returned 200 on
   that path). The API rejects some JSON Schema keywords there, so `anthropicOutputSchema` sends a copy
   without `minLength`/`maxLength`, numeric bounds, `maxItems` and `minItems` above 1, with
   `additionalProperties: false` on every object and each dropped bound written into the field's
   description ("at most 400 characters"). The reply is still validated against the full schema, so the
   trim and the repair prompt below work as before. A 400 about the output format (a model or schema the
   API cannot do it for) retries that call once as a forced tool, the path older models take.
   Every parsed reply gets LaTeX commands back that a JSON escape turned into a control character
   (`\text` written with one backslash parses as a TAB + "ext"; `repairLatexInValue` in `json-lenient.ts`).
   A lesson section that stops mid-sentence is a validation issue (`lessonIssues` in `lesson-format.ts`).
   **A string past its `maxLength` is shortened, not failed**, when that is the only schema issue
   (`trimOverlongStrings` / `trimToLimit` in `llm.ts`): cut at the last sentence end that fits, or at the
   last whole word plus "…" when no sentence of the field's `minLength` fits, never inside a word; the
   result must pass the schema and the caller's `validate`, else the repair prompt runs as before, and
   each trim is logged with its path and lengths. A numbered list's marker at the start of a line ("3.") is
   not a sentence end. Quiz and test questions opt out (`trimOverlong: false`): a word problem cut at a
   sentence end can lose the sentence that asks it, so they are repaired instead. So do lessons
   (`generateLesson`) and Raise hand's stuck points (`writeLessonHelp`): a section or worked example cut
   to fit loses its last steps and its answer, and a lesson is kept for good. A section that ends on the
   next marker of its numbered list (a last line "3." after a "2." step) counts as cut off (`endsMidSentence`). Ollama and Anthropic do not enforce `maxLength` while
   the model writes: Ollama's grammar leaves it out, Anthropic's structured outputs reject it (it goes as
   words in the description), and the forced `tool_use` used before got it in `input_schema` but did not
   hold to it (probe 2026-11-14: `claude-haiku-5-5` wrote 156-195 characters into a 120-character field,
   3 of 3). In B10, 19 of 20 Haiku course builds failed on 1-20% overruns (`what_it_is` 407-447 of 400,
   `level_description` 412-479, `domains[].focus` 201-228 of 200, `objective` 242-253 of 240) that two
   repairs never fixed. The caps stay as they are: the overruns were small, and a whole first sentence
   is still a full definition.
3. **Auto-detected model tier** (`tiny | small | medium | large`) drives prompt compression, schema
   relaxation, few-shot injection, and per-call timeouts. Matformer models (`gemma3n:e4b` / `gemma4:e4b`)
   get a name-based tier override so they don't mis-tier.
4. **Preflight before pipeline.** A one-shot probe fails fast on incompatible models.
5. **Checkpoint + resume.** `courses.generation_state` is written after each step; a failed run resumes
   from where it stopped (never delete the row on error).
6. **Code-assemble what doesn't need an LLM** (e.g. the L6 exam) for perfect reliability.
7. **A finished build opens its course only from the build screen** (`course-ready.ts`, App.tsx
   `onCourseCreated`). The build keeps running while the learner goes elsewhere; anywhere else they get
   a notice above the view ("Your course … is ready.", Open, ✕) and stay where they are, so a build never
   closes Settings or a dialog open in it. The notice goes once its course is open, by any route (Open,
   the course list, Home's Continue, or a build that finished while that course was on screen):
   `readyNoticeAfter` runs on every change of view, open course or notice.

### Content review (`content-review.ts`)

An optional check of **generated** content before a learner sees it. A small model writes lessons with
false facts (B9 rerun 2 on `gemma4:e2b`: at least 5 of 20 lessons, e.g. hydrogen and oxygen "produce
water and carbon dioxide") and promotion-test questions with wrong or unanswerable keys (about 10–17%).

- **One structured call** (`callLLMStructured`, schema-validated, tier-aware) per lesson, and per batch
  of fresh questions (8 a call on tiny/small, 20 otherwise). Each item gets a verdict: `ok`,
  `false_fact` (with the sentence), `wrong_key` or `unanswerable`, a short reason, and then a required
  boolean `statement_is_false` (after the reason, so the model commits once it has written why).
- **Code acts on the verdicts.** A lesson with a false fact is regenerated once, with the flagged
  sentences named as false in the prompt, and reviewed again. Parts still flagged are dropped; a lesson
  with no section left is not saved (the learner sees an error and can retry). Flagged questions are
  dropped and quiz.ts's top-up rounds refill them; the floor counts are unchanged. With a review model
  set, the review replaces the verify pass on fresh questions (it checks the key too).
- **Noise guard.** A `false_fact` counts only when `statement_is_false` is `true` and its quoted
  sentence is in the item (`quoteFound`). Code reads the boolean, never the reason's words: in B10, 4 of
  `claude-haiku-5-5`'s 5 lesson false alarms were `false_fact` verdicts whose reason said the statement
  was true, each costing a regeneration.
  Missing or unknown verdicts count as `ok`, and a failed review call keeps the content, so a confused
  reviewer can only let content through, never drain it.
- **The review's words never reach the learner.** They go to the log and into the lesson's one
  regeneration prompt.
- **Which model:** the `review_model` setting (`store.ts` `getReviewConfig` → `resolveReviewConfig`).
  Unset = the generation model, except that **lessons are not reviewed on the tiny or small tier**; `"off"` = no
  review; `"<provider>:<model>"` = that model on another provider (`parseReviewModel`), with the key
  saved for it, e.g. `anthropic:claude-haiku-5-5` so a local model writes and a cloud model checks, or
  `ollama:qwen3.5:9b` for the reverse. Settings always saves that form. A bare value (an older version's,
  or hand-edited; an Ollama tag such as `gemma4:e2b` is not a prefix) belongs to the provider
  `legacyModelOwner` gives it and is used only when that is the course model's provider; an Ollama tag
  named for a cloud provider (`anthropic:gemma4:e2b`) is ignored. A cloud reviewer is ignored, and the default applies, when
  its privacy confirm was never accepted here (`needsCheckingNotice`: that company's chat confirm, or the
  Checking model's own, for OpenAI, Anthropic or an Ollama cloud model) or no key is saved for it.
- **The Checking model setting** (Settings › Models, `ReviewModelPicker.tsx`) writes `review_model`:
  Same as the course model (unset), Off, an installed Ollama model, or a generation-catalog model of each
  cloud provider with a key saved here, all stored as `"<provider>:<model>"` (`reviewModelChoices`). A
  cloud choice is saved only after that company's one-time notice (`reviewChoiceNotice`, the same
  `CloudNoticePanel` as the provider buttons with its own words, `use="checking"` /
  `cloudNotice(feature, "checking")`: only the course topic and the course model's text are sent, and the
  chat and courses stay on the models picked above; `privacy-screens.test.ts` holds the gate). Accepting
  it stores `checking:<feature>` in `cloud_notices_seen`, not the company's own mark, so picking that
  company as the provider later still shows the chat confirm; an accepted chat confirm covers the Checking
  model too. `review_model`
  is importable like the other model settings; an imported cloud value does nothing until this PC's own
  notice was accepted (`cloud_notices_seen` is not importable) and a key is saved.
- **Measured on `gemma4:e2b` as its own reviewer** (B9 rerun 2's saved output replayed, 2026-11-14, one
  pass, prompt written before the replay, labels from the run's audit and Claude's reading of one test):
  lessons, 0 of the 5 known false lessons caught and 5 true statements flagged in 4 other lessons, so
  the lesson review is off on tiny. It is off on small too (`gemma4:e4b`, the 16 GB default): never
  measured as a lesson reviewer, and a false flag costs a regeneration plus a second review. Questions, 17 of 118 flagged and 14 of those truly bad: 12 of 12
  flags right on one promotion test of 38 with about 19 bad (money and clock arithmetic), but only 1 of
  the 5 confirmed wrong keys in the 80-question blind key-check sample, with 3 false flags. A small
  model's review catches checkable arithmetic, not facts; the lesson review needs a bigger or cloud model.
- **Privacy.** The payload is a function of (topic, generated content) only: no learner name, grade,
  answers, knowledge files or history. Lesson generation takes (topic, level, subtopic) and fresh
  question generation takes the syllabus, so their output carries no learner data. The quiz's review
  pool (questions this learner missed) is learner data, so it never goes to the review model, and its
  verify pass runs **only on a local model** (`privacy.ts` `isLocalModel`): the generation model when it
  is local, else this machine's default Ollama model if it is pulled (`store.ts`
  `getLocalVerifyConfig`), else the pass is skipped and the pool keeps only the validator re-check. Before
  2026-11-14 that pass ran on the generation model, so a cloud generation model received the missed
  questions (B10 audit). `content-review-privacy.test.ts` runs the generators for a fresh learner and for
  one with a full history and fails if the review payloads differ, if any cloud-bound payload of a cloud
  generation run holds the missed questions, or if a cross-provider cloud reviewer gets anything but
  the review builder's (topic, title, generated content).
- **Grading and the study plan stay local too.** Free-text answers (the learner's own words,
  `quiz.ts` `gradeAnswersBatch`) and the missed questions behind the study plan after a failed test
  (`generateStudyPlan`) go only to the model `getLocalVerifyConfig` returns. With no local model, answers
  code cannot settle (`gradeFreeTextDeterministic`) are passed leniently and stored as `graded_by
  'fallback'`, as when the grader fails, and the study plan is the one code writes from the missed
  questions. Both functions refuse a cloud config themselves, so a screen that passed the generation
  config by mistake still sends nothing; the same privacy test fails if any cloud-bound payload holds an
  answer or a missed question. Before 2026-11-14 both ran on the generation model. This is what lets an edition send generation
  and the review to a cloud model without sending anything about the learner.
- **One verdict per written answer.** The grading schema (`quiz-grading.ts` `batchGradeSchema`) names a
  required key per answer (`answer_1`…`answer_N`, `feedback` before `correct`), so Ollama's grammar
  cannot end the reply early. With a list of any length, `gemma4:e2b` (the default below 14 GB) closed it
  after the first answer in most batches and the rest were passed as `fallback` (TerraTutor's B10 round
  3: 8 of 20 marked). The prompt compares the student's words with the key; it no longer asks for
  generous partial credit, under which e2b and e4b marked typed nonsense right. The results screens
  show a `fallback` answer as not checked (`answerMark`, `UNCHECKED_NOTE`, `uncheckedSummary`), never
  with a right answer's tick; it still counts as right. The grader's `feedback` is shown to the learner on
  the results, and the prompt asks for a sentence "on what the student wrote", so code rewrites it before
  it is stored (`quiz.ts feedbackForLearner`, TerraTutor click test 2026-11-19: a typed "xyz" got "The
  student did not provide an answer."): a wrong answer whose feedback says nothing was answered gets
  "That doesn't answer the question yet." (`NO_ANSWER_FEEDBACK`), and any other feedback about "the
  student" gets "Correct." or `CODE_MISMATCH_FEEDBACK` for its mark. The prompt is unchanged. The mark
  changes in one case, a backstop behind the gate below (ported from TerraTutor #245): a right mark whose
  own feedback plainly says no answer was given ("The student did not provide an answer.", "No answer was
  given.", "That is not an answer."; `SAYS_NOTHING_ANSWERED`) is marked wrong with `NO_ANSWER_FEEDBACK`.
  Words that can be about the topic ("Yes, Jabberwocky is a nonsense poem.", "random letters and
  numbers", "no response to touch", "unrelated to the question") only have the feedback rewritten, and a
  line that also says but, though, right, correct or yes ("did not write the unit, but 12 is right")
  keeps its mark.
- **An answer that answers nothing is marked by code** (`non-answer.ts isNonAnswer`, ported from
  TerraTutor #245; its click test 2026-11-19 part 2: in one fractions quiz `gemma4:e2b` marked 4 of 5
  typed "xyz" answers right, and a re-grade of the same rows marked them wrong 3 of 3 times). Before any
  model call, an answer code could not settle that is empty, has no letter or digit (unless the key has
  none, ">", or the key or question names a sign the learner typed: ">" for "greater than", "?" for "a
  question mark", "%" for "percent sign" or "modulo", "{}" for "curly braces", `SIGN_NAMES`), or is one to four lower-case keyboard-mash tokens
  ("xyz", "asdfgh", "sdf jkl": an alphabet run, unless the key is one letter or the question is about
  letters; one letter over and over, "jjjj", or a mash with a stretched letter; five letters or more on
  one keyboard row with no a/e/i/o/u, "qwrtp"; or three keys side by side on the middle or bottom row,
  four on the top) that neither the dictionary nor the word list knows and that are nowhere near a word
  of the key or question nor the key's initials ("jfk", "nyc"), is stored wrong as `'exact'` with
  `NO_ANSWER_FEEDBACK`, with or without a local model, so the quiz score, the level test's result and
  mastery progress count it wrong; "I think I was right" still applies to it. A digit, a capital, one
  or two letters, a listed word ("qwerty", "hmm") or a sounded-out misspelling ("nepchune", "omnivour") is
  never one, and no vowel or a run of consonants is never enough on its own: a K-2 spelling of a right
  answer other than the key ("shrk", "trtl", "wtr", "dsk", "tre"), an abbreviation ("fdr", "jfk", "hcl",
  "dhs", "cnn"), a sound word ("grrr", "shhh"), a name ("pittsburgh") or a German word ("tschuss") goes to
  the model, or offline passes unchecked as before.
  `non-answer.test.ts` runs every typed answer in the grading dev sets through it (none is one) and lists
  those shapes, which the dev sets lack. The chat's answer check uses the same gate (below).
- **A safety disclosure typed outside the chat is not marked** (ported from TerraTutor #175). The chat's
  own check (`child-safety.ts isSafetyDisclosure` with the learner's grade, nothing wider) reads what the
  learner types into a quiz or level-test written answer, the study quiz's "In your own words, why is that
  the answer?" (once it is saved, on blur; a cleared box is saved too, as NULL, so erased words, a
  disclosure included, don't stay in the database: `db.ts updateQuizQuestionSelfExplanation`, ported from
  TerraTutor #226) and the new-course topic, and a hit shows `SAFETY_NOTICE` with a
  read-aloud button (`components/SafetyNotice.tsx`; at the chat's larger 1.25rem for K-2 on the question and
  the quiz and level-test results, TerraTutor #231). On a question the notice shows as soon as the answer
  is recorded (`QuestionRenderer`, `quiz-grading.ts showsSafetyNotice`), and again on its results row in
  place of the answer, the key and the not-checked note (`showsAnswerAndKey` is false for it). The answer
  is not marked: `gradeAnswersBatch` never settles it by code or sends it to a model, and passes it as
  not checked (`graded_by 'fallback'`), so it is never a wrong mark and the answer stays in the attempt. On
  a level test it can make the test wait for the learner's own mark like any unchecked answer; the marking
  list shows the notice above it. On the new-course topic, Create shows the notice and, under it in plain
  text (not the red error box), `SAFETY_TOPIC_COURSE_LINE`; both go once the topic is changed. No course is
  made from it, however often it is pressed (TerraTutor #215):
  the topic would be the course's title on every screen, and would go to the model and web search. A false
  hit ("suicide prevention") is asked for in other words. With no grade set a pregnancy message is none of
  these, as in the chat. `safety-written-answers.test.ts` and `views/dashboard-topic.test.ts` pin it.
- **A level test does not count an unchecked answer.** On a quiz a `fallback` answer still counts as
  right. On a level test it does not count toward passing until someone marks it (`level-test.ts`
  `levelTestResult`): the stored score leaves it out, and the result waits only when the unchecked
  answers could still pass or fail the test (it passes even if every one is wrong, or fails even if
  every one is right, and then nothing waits). A waiting test has `passed` NULL and at least one
  `fallback` row; each answer stores its part, `current` or `review`, in `quiz_questions.test_section`
  (migration 20), because the review section has its own bar. OpenEdu has one learner and no grown-up,
  so the learner marks them: the results screen (and the level test, opened again later) shows each
  one with the answer key and Right / Not yet (`components/quiz/CheckAnswers.tsx`). The marks are stored
  as `graded_by` `'self'` and the test is decided by `level-test-checks.ts` `settleLevelTest`, which
  moves the course up after a pass. A waiting test blocks a new attempt at that level, and a test not
  passed (`passed` 0) now starts the 24-hour wait even when only the review section fell short. The
  wait is counted from `completed_at` read as UTC (`level-test.ts` `retakeWaitLeft`); read as local
  time it ran 24 hours plus the UTC offset. While that wait runs (`levelTestFailed`, the rule the test
  screen uses), or the level's last test waits for its marks (`pendingLevelTest`), Home's Continue and the
  Next step card (`next-step.ts rankNextSteps`) never say "ready to move up": they say when the test opens
  again and offer a practice quiz, or that the test is waiting to be marked.
- **A level test that came out short is not given.** `quiz.ts` `levelTestShortfall` refuses a
  generated test under `TEST_FLOOR` (30) questions, or one whose review section came back empty
  although the course has earlier levels (`reviewWanted`): no attempt is created, so the test is not
  taken and cannot promote, and the intro says why and to try again. The pass rule counts an empty
  review section as passed, which is right only on a level 1 test. A review section under
  `TEST_REVIEW_FLOOR` (3) questions is refused the same way: with 1 or 2, one miss there is 0% or 50%,
  under the 60% review bar, and fails a test that is otherwise 97% right; from 3, one miss leaves 67%.
  The pass rule itself is unchanged, so stored tests replay as they were decided. A test between the
  floor and its target is given with a note (`level-test.ts fewerQuestionsLine`). The target is 45, or 35
  for a test with no review section (Level 1: `quiz.ts levelTestReviewLevels` finds no earlier levels,
  `levelTestTarget`), and the ready, making and result screens say so: such a test's "What to expect"
  (`levelTestExpectLines`) and its failed result (`levelTestFailLine`) name no review section and no
  review bar, and its making screen has no Review step. The review section's slots go round the reviewed
  levels, newest first, each level with its own next topic and a level with fewer topics starting its own
  over (`quiz.ts levelTestReviewSubtopics`), so every level gets an even share whatever its topic count
  (levels of 8, 6 and 1 topics: 3, 3 and 4 of 10) and the level just finished is never left out
  (TerraTutor live test part 12 issue 6: taken oldest first, 10 questions over 17 topics gave it none;
  ported from TerraTutor #274). The batch path (a cloud provider) asks once per subtopic for all its places
  in that list (`generateBatched`).
- **A learner can always leave a quiz or a level test.** On Ollama the questions are written one model
  call each (20 for a quiz, 45 for a test or 35 for one with no review section, plus top-ups), which
  on a computer with no graphics card is slow. Both "making" screens have "Stop and go back": it
  aborts the `AbortSignal` the screen passes to
  `generateQuizQuestions` / `generatePromotionTestQuestions`, which reaches every `callLLMStructured`
  (the model load too), the verify pass and the content review; `quiz.ts` `stopIfAborted` then rejects
  instead of returning a short set, so no attempt is created and nothing is taken or counted
  (`quiz-stop.test.ts`). The level test's ready screen says that making it can take a long time and can
  be stopped (`level-test.ts` `testMakingNote`; no timing is given because none was measured on such a
  computer). A begun level test has "Stop the test", which asks once (`STOP_TEST`, `stopTestBody`) and
  leaves the attempt unfinished: never scored, the level unchanged, no retake wait
  (`getLastPromotionAttempt` reads finished tests only). The answers already given stay saved, so a
  missed one can come back in a quiz (`getReviewPoolQuestions`), and the confirm says so when there is
  one (`db-level-test-stop.test.ts`). Closing the window does the same; the Titlebar stays over both
  screens so it can be closed. The stop can skip the wait only because a level test marks nothing
  before Finish: every answer shows as recorded, never ✓ or ✗ or the key (`QuestionRenderer`
  `marksAtFinish`), so a learner cannot watch a run go badly and stop it to dodge a failed test's
  24-hour wait. The marks appear on the results screen. A practice quiz's "Exit Quiz" asks first, inline,
  once a question is answered (`quiz-grading.ts LEAVE_QUIZ`, `leaveQuizBody`): the quiz stays unfinished,
  with no score, and the Quiz tab makes a new one next time; its saved answers still count as practice
  (per-topic accuracy and the review pool; `views/quiz-exit-confirm.test.ts`).
- **A handed-in level test survives the app closing while it is graded.** Grading a test's written
  answers is one batch call on the local model after Finish, and on a slow computer it can take minutes
  (a cold model load on top). Finish first stores a timed-out test's unanswered questions as wrong, each
  with its section, then writes the time taken (`level-test-checks.ts handInLevelTest`,
  `db.ts markLevelTestHandedIn`); the other answers are already stored, so a test graded later scores
  the same questions in the same sections as the finish. An attempt with a time and no `completed_at` was handed in and never
  graded, which a stopped test or a window closed mid-test never is. Opening that level's test again
  finds it before anything else (`getHandedInLevelTest`) and finishes it from the database
  (`level-test-checks.ts finishHandedInLevelTest`): only answers still unmarked are graded, with the same
  grader; `completed_at` and the result are saved as at the finish, `completed_at` dated at the hand-in
  (`started_at` plus the time taken, never later than now), so the test's time and result are on the
  day it was taken and a fail's wait runs from then; a pass moves the course up once
  (`advanceCourseAfterPass`); a test whose written answers no model checked waits for its marks as usual;
  then the screen runs the finish's other saves, a fail's study plan included. `completed_at` is written
  only while it is unset (`db.ts completeHandedInLevelTest`), and only the finish that wrote it counts
  anything, so an attempt is never finished twice, not even by two opens at once (React StrictMode in
  dev); a fail starts the 24-hour wait like any other. The grading screen says the answers are kept
  (`level-test.ts GRADING`) only once the hand-in write worked. Quizzes are not covered yet. "Checking
  eligibility" has a Back button and says when the check failed.
- **Ollama stopped is not a weak model.** A question call or verify pass that fails because Ollama can't
  be reached, or doesn't have the model (`plain-language.ts` `ollamaUnavailable`, matching the sentences
  `llm.ts` writes), stops making the quiz or test at that call instead of skipping the question. No
  attempt is created (so no short review-only quiz starts from the missed-question pool), and the screen
  shows `friendlyError`'s Ollama sentence, never "pick a more capable model". The course build does the
  same for a subtopic expansion: the level fails unsaved, so resuming rebuilds it, instead of saving a
  placeholder subtopic. A chat reply whose stream breaks after text reached the learner ends as
  `stalled` and is saved with its marker; with no text yet, the error names Ollama. A failed
  `getOllamaVersion` probe is not cached, so structured calls get the schema format again once Ollama is
  back (`ollama-down.test.ts`).
- **Code settles an answer that is the key in another form.** Before the batch goes to the model,
  `answer-match.ts` `settleByCode` puts the answer and the key in one form (case, punctuation, a leading
  "it's" or article, number words as digits, plurals) and accepts the answer when it is the key or one
  of the key's accepted forms: a part of the key in brackets or after a slash, the key's number with
  none, some or all of its own units ("a hundred degrees" for "100 degrees Celsius", never an added
  unit, units in the key's order, so "60 hours per km" is not "60 km per hour"; the degree sign reads
  as "degrees", so "100 degrees C" is "100 °C"), an ordinal in words or digits with the key's other
  words ("the fourth planet" for "4th planet"; never "4" for "4th", and "the fourth" alone goes to the
  model), a spelled formula ("h two o"), a person's surname when the question asks who or names a
  person's role ("Which scientist", "Name the author") and the key is a name: its last word, or for a
  name of 3-4 words its last two ("conan doyle", never "w bush" for George H. W. Bush), never under a
  choice, for a role the question does not ask for ("Which country's president"), for a key that names a
  place or a thing ("South Africa", "Soviet Union": a direction, "New" or "Holy" first, or an adjective
  in the dictionary before an everyday word), or when the question itself says
  the surname ("Which Roosevelt...?", "Lincoln's wife"), also after a title in place of the first name
  ("madame curie", "dr king", "lord byron"), under the same guards. "Dr" says nothing of the person; a
  title that says man or woman ("mrs", "lord") counts only when the question says the same and never the
  other ("the first woman", "his"), so "mrs roosevelt" for Franklin or "mr curie" for Marie goes to the
  model. An amount with its
  sign written as a word: a depth or height ("11 meters below the surface", "11 m down" for -11 m, only with a unit of length), a balance ("$15 overdrawn", "owes $15", "$15
  in debt"), a temperature ("15 below zero"), a score ("15
  points behind", "3 under par" on a question that says par), and, only on a question whose last
  sentence asks for a change, a profit, a gain or a loss, a change ("a loss of $12", "a drop of 8
  degrees", "down 12"); a change form is never a balance or a temperature,
  nor the other way round. Only the key's amount and the sign the word means ("$15 in credit" for -$15,
  a bare "$15" or "fifteen" go to the model; a direction word is a sign nowhere else), never on a
  question that asks for the sign (an integer, a signed or negative number, "represent", "express") or
  already says the amount and a word of the same direction ("A diver is 11 m below the surface"). Only a key written negative carries a direction code can match: a
  positive key is how an unsigned size is written ("15" for a score that went from 40 to 25), so a rise, a
  credit, "above" or "ahead" for a positive key always goes to the model. A minus before a dollar sign is a sign ("-$15" is
  -15), so "$15" is no longer taken for -$15 (nor "-$5" for $5). A year said in pairs ("twelve
  fifteen" for 1215, "nineteen sixty-nine", "eighteen oh five", "twenty oh one", "two thousand and
  one") for a key of 1000-2099 in digits, only on a question that asks "what year", "which year" or
  "when did/was", never one about a count or a size ("How many books", "number of"), a clock time, a
  choice of years ("1215 or 1512?"), one that says the key, or one that asks for a form;
  and a one-edit misspelling of a key word of 6 letters or more when the answer's word is not
  itself a word in the bundled dictionary ("neuron" for "neutron" goes to the model), nor the key's
  word with a negating prefix added or taken off ("abiotic" for Biotic), a contrasting affix swapped,
  or a function word WordNet lacks ("toward" for Coward): the misspelling note's guards (#328). Never two edits
  ("omnivour" goes to the model: "glucogan" is as close to glycogen as to glucagon). No
  misspelling counts when another dictionary word is one edit from the answer's word ("slovania"),
  when a word the question offers is as close, or when the key word is not in the dictionary (it has
  no names of places or people, so "Zambia" for "Gambia" goes to the model). A name has its own rule:
  a capitalised key word in neither the dictionary nor the English word list (Sahara, Pompeii) takes an
  answer word in neither that keeps its first and last letters and is one slip of spelling by ear away,
  two for a name of 7+ letters (a vowel for a vowel, a vowel added or dropped, a letter doubled or
  undoubled, two neighbours swapped: "sahera", "pompei"), unless a word of the question or key, a
  country, a US state, a continent or a planet is as close ("slovania" may be Slovakia; "Zambia",
  "niger" for Nigeria and "george" for Georgia go to the model). A clock time in words settles for a
  clock-time key ("quarter after eleven" for 11:15, "noon" for 12:00 p.m.); a.m./p.m., "in the
  morning" and the like only when they are the key's half of the day, and no half only when the key
  has none or the question pins it ("half past three" for 3:30 p.m. after "leaves at 3:10 p.m.", and
  "3:30" too). A half the answer gives and the key does not goes to the model ("1:30 a.m." for 1:30 on
  an elapsed time that crosses noon), and so does, on a conversion, a time without its half, in words, or
  in another form than the key's ("4:15", "quarter past four" or "4:15 p.m." for 16:15): a conversion
  is a question that says anything about the answer's form (any hour-clock wording such as "24-hr" or "24h", military,
  railway, standard or digital time, "a.m. or p.m.", digits, words, or write / convert / express) or gives
  the key's time of day written another way ("Write 16:15 ..." for 4:15 p.m.). A time in words is never
  marked wrong. A sign's name settles
  when the key is the sign itself ("greater than" for ">"; never "greater than or equal to" or "less
  than"), never the sign for a key that is a name, and only to fill a blank between two numbers
  ("7 __ 2") on a question that neither shows the sign nor says a word of its names or what it does
  ("Which symbol means greater?" goes to the model). A key of 1-3 letters may be written spaced
  or dotted ("n a" for "Na"), but letters cased as another element symbol never settle ("CO" for
  "Co"), and on a question about symbols or formulas such a key needs its own case. It never accepts
  on a shared word ("red" for "red blood cells"), and it compares words in order, so the key's words
  reversed ("4 girls per boy" for "4 boys per girl") are not the key. A number never settles past the
  key's other words when they say something the answer contradicts or leaves out: another noun ("6
  arms" for "6 legs"), am/pm, a sign, direction or fraction ("4" for "Negative 4", "2" for "Two
  thirds"), another unit or an ordinal ("1st" for "1 second"), or any word that is not a unit ("4" for
  "4 light years", "2" for "2 dozen eggs" go to the model). The only word a number may gain or lose is
  the thing a "how many" question counts ("12 pencils" for "12", "6" for "6 legs"; not "12 packs").
  When the question offers a choice ("Is noon 12 AM or 12 PM?", "10 cm vs 10 m?") or already says the
  number, the answer must give the key's whole answer. These rules never mark an answer wrong; what code
  cannot settle goes to the model as before, and what it settles is stored as `graded_by` `'exact'`. A
  formula's count is no longer read as a number ("CO2" had passed for "H2O" as the number 2).
- **Code decides a number and unit both ways, when it is sure.** When the key and the answer are each one
  quantity and nothing else (`answer-match.ts` `settleQuantity`: digits, commas, a leading dot,
  fractions and mixed numbers, scientific or e notation, "150 million", number words, a sign or "below
  zero", and one unit from a small table: length, mass, volume, time, square and cubic, one unit per
  another such as km/h or g/cm³, percent, money, temperature on one scale, or a clock time), code
  converts units and compares amounts. The same amount is right ("1 g/mL" for 1 g/cm³, "8 mL" for 8
  cm³, "16:15" for 4:15 p.m., "45%" for 9/20 when the question asks for no form; on an estimate question,
  within 10%: "1,050" on "Estimate 49 x 21"). Code marks an answer wrong only on a gross miss: another
  kind of unit ("8 cm²" for 8 cm³), a factor of about 10, 100 or 1000 ("4.5%" for 45%, "0.33 g/cm³" for
  3 g/cm³, "-15 km" when the question asks for meters; not "45" for 0.45, the same number read as a
  percent), a.m. for p.m., the other sign only when the question is nothing but an expression ("2" for
  "What is 3 - 5?"; in a word problem either sign may be meant, so the model decides), or, when the question gives the numbers and
  asks for no estimate, a different fraction for a fraction key that does not say about ("2/8" for 1/2)
  or more than 20% apart ("75 cents" for $1.75). A bare number for a percent key is read as a part when
  that is nearer ("3/4" for 70% is 75%). Such a mark is
  stored as `graded_by` `'exact'`, wrong, with the feedback "This does not match the answer key."
  Never on precision alone: a measured fact ("340 m/s" for 343 m/s, "8,848 m" for Everest, "3/4" for
  7/10 or 70% of Earth's surface), an
  estimate, pi or a rounded conversion factor goes to the model. Code also leaves to the model: an
  answer that says "about", has two numbers, a range, an expression or any word the table does not
  know; a one-letter unit of another kind ("9 m" for 9 m², which may mean minutes); another temperature
  scale, or a scale left out when the amount differs ("32 degrees" for 0 °C); years against days, and
  months against days or weeks even on an "about" key ("about 2 months" for about 61 days); a bare
  number that may be the key in some other unit ("1000" for 1 L, "0.45" for 45%) or on a question that
  asks for the unit; a bare count other than the key on a question that names what it counts ("How
  many fourths", "in thirds"; "3" for 3/4 there is right); the right value in another form than the
  question asks ("0.45" on "Write 9/20 as a percent", "75/100" for simplest form, "30 × 10^3" for
  scientific notation, "1500 m" on "in kilometers?"); the amount a conversion gives, given back in its
  own unit ("3 feet" on "Convert 3 feet to inches" or "3 feet = ___ inches", "250 cents" on "How many
  dollars is 250 cents?": `givesBackAmount`, only when the question also names the key's unit, so "1 hour"
  for 60 minutes on "How long is one hour?" stays right); a ratio; and any other clock time. Measured in
  `src/lib/eval/results/2026-11-16-grade-dev-numbers.md`. The table also reads decades, centuries,
  millennia, fortnights and months ("5 decades" for 50 years, "a fortnight" for 14 days, "1.5 years"
  for 18 months), but only to accept: an amount in one of these is never marked wrong ("4 decades" for
  50 years goes to the model), and a bare number is never read in one. Nor do they settle where the
  answer may be the question said back: a key that is the word ("A decade"), a question that names one
  of these units ("How long is a decade?") or says the answer's amount ("What is a period of ten years
  called?"). Measured in `src/lib/eval/results/2026-11-16-grade-dev-restate.md`.
- **A note to the model on a misspelling code cannot accept.** An answer that is the key with a word
  one edit (key word 4+ letters) or two edits (7+) off ("skelitin" for skeleton) goes to the model with
  a note under it: `"skelitin" may be a misspelling of "skeleton". If it is, mark it correct: for this
  answer, spelling is not marked.` (`answer-match.ts` `misspellingNote`, `quiz.ts` `misspellingNotes`).
  The model still decides. No note when the answer's word is the key's word with letters added at the
  front, which may mean the opposite ("unextinct", "intransparent"; `prefixAdded`, which also takes a
  negating prefix on the key's word one edit off, "atipical", and the key's word with a negating prefix
  taken off, "matchable" for Unmatchable), when the answer swaps a contrasting prefix or suffix of the
  key's word (hyper/hypo, inter/intra/extra, mega/giga, bi/tri/penta/hepta, -philic/-phobic,
  -philia/-phobia, -itis/-osis, -ectomy/-otomy, -tion/-tor and others;
  `affixSwapped`: "hypoventilation", "lipophobic"), when the key writes the word in capitals (an acronym
  or symbol: "NADPH" for NADP), when it is a function word WordNet lacks, a contraction typed without its
  apostrophe included, or one is as close ("until" for Untie, "their" for Heir, "theyre" for there), when
  a word of the question is as close ("farther or further?"),
  when the answer's word is a real word, in WordNet or in the bundled English word list (unless it is
  the key's word with one British/American spelling swap, our/or, ise/ize, re/er, ae/oe/e, ph/f, ll/l, ium/um, and the dictionary lists the two
  as synonyms: "aluminium"; WordNet's synonyms alone also hold other forms, bacterium for bacteria,
  earlier for earliest), when the key's word is not in the dictionary, or when another real word is as
  close ("glucogan": glycogen; "orbet": sorbet), counting another word's -ing, -ed or -s form the
  dictionary resolves ("attatching" for Attacking: attaching; "enhaled" for Exhaled: inhaled). The check
  reads every one-word dictionary headword once per session (`dictionary.ts` `oneWordHeadwords`), only
  when an answer needs it, and makes the forms from them with WordNet's suffix rules
  (`answer-match.ts` `formsWithin`). WordNet lacks many real words ("chalcogens" for Halogens,
  "granivore" for Carnivore, "voltammeter" for Voltmeter), so the answer's word is also looked up in
  `public/wordlist/` (`wordlist.ts` `inWordList`: one shard by two-letter prefix, fetched when asked
  for), which `scripts/build-wordlist.mjs` builds from the word-list npm package (MIT, 274,137 words,
  version and sha256 pinned in `meta.json`, licence in `LICENSE` beside it). If the dictionary or the
  word list cannot be read, no note. A batch with no note
  gets the old prompt byte for byte; in a batch with a note, each answer is kept to one line and an
  answer that opens with "Note:" has its colon replaced, so no typed answer passes for a note. Measured in
  `src/lib/eval/results/2026-11-16-grade-dev-misspelling-hint.md`.
- **"I think I was right."** A small model still fails some right answers, so on the quiz and level
  test results screens a written answer the model or code marked wrong (`graded_by` `'model'` or
  `'exact'`, wrong) has the
  button "I think I was right" (`components/quiz/MarkAgain.tsx`). The learner compares it with the key
  and marks it Right or Not yet, stored as `'self'`. `written-answer-checks.ts` `markAgain` counts the
  quiz's score again, or decides the level test again the way `settleLevelTest` does: a failed test
  the mark passes is passed and the course moves up; one that now depends on answers no model checked
  goes back to waiting for them (`reopenLevelTest`); one whose result cannot change stays decided with
  its score counted again. Only a model's or code's wrong mark can be marked again, never the key's, a
  right exact match or a hand mark.
- **A mark made after the finish redoes what the finish saved.** The finish saves skill mastery, the
  course's progress and the tutor's progress context, a level test's flashcards from its misses, and the
  study log line with its "Needs review" note (`finish-effects.ts` `saveFinishEffects`, run by both
  screens). `markAgain` and `settleLevelTest` then run `recountAfterMarks`, which redoes each from the
  stored answers through the same functions: a skill whose right answers changed gets this attempt's new
  score and then every later attempt's at that level, in finishing order (`updateSubtopicMastery`);
  progress and the context are worked out again; a question marked right loses the card made from
  missing it unless another attempt still has it wrong (cards the learner made are never touched), and
  one marked wrong gets its card; the study log line (found by its date, "Quiz" or "Level test", and old
  score; a level test's line written before it had its own name still says "Quiz" and keeps it) and the
  note are written again. What it does not redo: mastery is never taken away (a lower score flags the skill for
  review instead, the app's own rule); answers with no skill id; a line no longer in the log. A failed
  test's study plan joins its log line when the model finishes it (`addStudyPlanToLog`), only while the
  line is as the finish wrote it, and a rewrite drops a plan when the wrong answers changed, since it was
  written for them. No model is asked again. The results screens make a mark wait for the finish's saves.

## The tutoring runtime (`kernel/`, `tools/`, `skills/`, `permissions/`)

A tutoring turn is owned by the **kernel** (`TutorEngine`): it assembles a layered system prompt, runs the
model, dispatches **tools**, and applies **stop hooks** to decide when the turn ends. Capabilities the
tutor can invoke are **EduTools** (zod-schema'd, modeled on Claude Code's tool shape) — e.g. notebook
search/ingest, math/diagram render, knowledge-map updates, mastery marking, and a mid-turn "ask the user"
tool. Behavior is composed from **skills** (`src/skills/*.md`; user-sideloaded bundles are not implemented yet):
markdown files with frontmatter that gate on subject/tier. A per-tool **permission** policy
(allow / ask / deny, with Standard · Cautious · Trusting presets) governs what the tutor may do on its
own. Three rows' tools also run with no tool call: the grounding stage searches the notes and the library
before every reply (`ground.ts groundingSources`), and the post-turn reflection updates the knowledge
files after it, never after a safety disclosure (`knowledge.ts updateKnowledgeFiles`). Deny on "Search your notebook", "Search the library"
or "Update knowledge map" stops that half too (TerraTutor #202, ported). Ask cannot stop to ask before
every reply, so there it runs like Allow, and Settings › Tutor Permissions › Advanced says so under those
rows (`permissions/rules.ts AUTOMATIC_USE_NOTES`). Quiz and test results are always written to the study
log.

A course's **domain skill** (`math-tutor`, `science-tutor`, `code-tutor`, `music-tutor`) is chosen in code
on every turn (`skills/trigger.ts`, `kernel/chatSkills.ts`), with no model call. It decides which drawing
tools the tutor is offered: `diagram.render` comes only from a domain skill, and `math.render` only from
`math-tutor`. Each domain skill lists subject words in `trigger.course_subject`, matched on word boundaries
(a plural `s`/`es` counts). The course's topic decides first: the first domain skill with a word in it
wins. A topic with no subject word falls back to the course's stored syllabus: the skill whose words
appear in more than half of the subtopics (title plus key concepts), and in at least two, wins. One
"Rhythm and Meter" subtopic in a Poetry course does not make it a music course. Phrases in
`trigger.course_subject_exclude` are taken out first ("political science" is not science). Because it
runs on the topic and syllabus every course already stores, courses made before a word was added route
by it too. Physics stays with `math-tutor`. Click test 2026-11-14: a course called only "Fractions" got
no domain skill, so the tutor was never offered `diagram.render` and could not draw. On a sweep of
K-12 titles (`skills/subjectSweep.ts`) the topic alone had missed 33 of 42 math titles, and no science
course had a domain skill. Now 0 of 42 math and 0 of 22 science titles miss. On 70 held-out titles,
written by an agent that never saw the word lists, 2 of 40 math and 4 of 30 science titles miss by topic
alone ("Number Bonds", "Phases of the Moon"…), and none of 40 other titles routes wrongly. A course with
such a title still routes by its syllabus. Known and accepted: "Shapes in Art" is offered the math tools.

When Ollama cannot parse a tool call the model wrote, it fails the whole request (HTTP 500, or an error
line in the stream). If nothing from that model call had reached the student yet, the kernel answers that turn with one call
that offers no tools and drops the tools manifest from the system prompt, and records it in the turn
result (`toolCallRecovery`). Any other provider error fails the turn when nothing was shown yet; once
something was, the turn ends as stalled and keeps what was shown (`persistedReply`, below).

Three things do not wait for the model to choose a tool, because small models rarely do (on
`gemma4:e2b`, `flashcard.create` 0/20 and `ask_user.question` 2/20 in TerraTutor's B9 readiness run):
- **A flashcard the student asks for** (`kernel/flashcardRequest.ts`). Code decides the message asks for
  one card (a request verb and a singular "flashcard" in one sentence, with no negation before the verb,
  no question opener such as what/how/"can you show", and no "for each"/"all of"). Unless the permission
  rules deny `flashcard.create`, or the message is a safety disclosure (then nothing runs), a "Making a flashcard…" chip shows and one
  structured, validated call writes the two sides from the request and the tutor's last message (no
  repair attempt, 45 s deadline). The card goes through `flashcard.create`'s own dispatch (permission
  rules, the confirm card, the "Card minted" chip), in any mode; the reply call gets a note saying it is
  saved and is not offered the tool again that turn. The call shows in `toolCalls` with `byApp: true`;
  the eval runners count only the model's calls (`kernel/modelToolCalls.ts`), and the tool goldens turn
  the stage off (`flashcardStage: "off"`). A failed or timed-out card call clears the chip and leaves the
  request as it was. Cost: on Ollama the card call is its own short prompt, not a continuation of the
  turn's prefix, so on a card turn the reply misses the prefix cache and re-prefills the system prompt
  and tools manifest once.
- **Choices written as a list** (`kernel/replyChoices.ts`). A completed reply that made no
  `ask_user.question` call of its own (the app's topic picker does not count) and ends with a short
  numbered or lettered list next to a question that asks for one pick (which / choose / pick, and not
  order, two of, all, each, why, explain, notice, another) carries those choices in `replyChoices`.
  Labels with LaTeX, a blank (`__`) or a trailing `=` don't
  count; a lettered list needs its question before it. A bulleted list (-, *, + or •, one style) counts
  only when its question also asks what the student wants (would you like, do you want, should we…),
  since bullets are also how a tutor lists facts it then asks about. Emoji after the question mark
  ("Which one sounds best? 😊") don't stop a line counting as the question, here or in the chips'
  `endsWithQuestion` (`withoutTrailingEmoji`, click test 2026-11-14). Anything in doubt gets no buttons. The chat shows
  them as the ask_user buttons, with only the stuck chips, "Review due cards" and "Check if I've got this"
  beside them (`chipsBesideChoices`), and a pick is sent as the student's next message. The reply text is unchanged.
  The question is always a line of the reply, so the buttons show without it when the reply ends on it
  (`repeatsQuestion`, below).
- **The topic picker that opens a mastery check** (`kernel/assessPicker.ts`, ported from TerraTutor #244).
  `assess.md` asks the tutor to let the learner choose which subtopic to be checked on with
  `ask_user.question` when more than one still needs checking; `gemma4:e2b` made that call in 2 of 20
  turns (TerraTutor's B9), 3 of 20 (rerun 2) and 0 of 6 in TerraTutor's click test of 2026-11-19, so a
  learner almost never saw a question card. Now, when an assess-mode turn's newest message opens the check
  (`asksForMasteryCheck`), `ask_user.question` is offered, the caller can show a card, and two or more of
  the level's subtopics are not mastered, the app makes the call itself in place of the turn's first
  model call: "Which one should we check first?" with those subtopics' titles (syllabus order, at most
  five). It runs through the same steps as a card the model made (claim filter, dispatch, the model's
  record of the call as its own, a safety disclosure typed into it handed back as `cardMessage`), is
  recorded with `byApp: true` (so the eval runners still count only the model's calls), gets no answer
  check (a topic has no right answer), and does not stop `replyChoices` on the reply after the pick. Not
  on a safety-disclosure turn. In the chat that means the assess chip only (or its text edited before
  sending, or its exact words typed, `isAssessChipText`, ported from TerraTutor #280): any other typed
  request ("quiz me", "can you check what I've mastered?") runs in explain mode
  (`chatTurnMode`), so it gets the tutor's own question and no picker. The picker runs with no model, so
  it is not something the turn keeps on its own: a model call that fails after the pick (Ollama stopped)
  fails the turn as one with nothing shown, and the chat shows the plain error (`friendlyError`), saves
  no reply and never says `STALLED_TURN`.
- **The "which next?" picker** (`assessPicker.ts nextPickerCard`, ported from TerraTutor #278). TerraTutor
  live test 2026-11-20 part 13, issue 6: after the app marked the first skill, `gemma4:e2b` named the next
  subtopic in prose and showed no card, so the answer on it could not be tied to a skill and nothing was
  saved. Now, on a later turn of the same check, when the skill the check is on (`checkedSubtopic`) is
  mastered in the saved syllabus and two or more are not, the app shows "Which one should we check next?"
  with their titles, in the same place and the same way as the first picker. Only where `appMark` runs (a
  `tiny` or `small` chat model, the mark tool offered), not on a turn whose newest message opens a check
  (the first picker's), only on a turn whose typed answer the check graded `correct` on the tutor's own
  question (not `on` a hint's or the opening's, which also gets code's "Now back to the question:", not
  `reworded`, not one that answers nothing), only while the check stays open for the answer after it
  (`ASSESS_LOOKBACK`), and once per picked skill (not again after the learner typed into it). So a hint or
  help request, "I don't know", a meaning question, a flashcard request or a wrong try never brings it up:
  TerraTutor's review 2026-11-20 had a hint, a wrong answer then the answer given away, "can you explain
  it?" and "I don't know" each show the card, and the right answer after the pick mark the skill though it
  was no first try. The learner's message on that turn (often the answer to the tutor's follow-up on the
  mastered skill) is graded as before and marks nothing. Code's "That's right." (`VERDICT_FALLBACK.correct`)
  is shown before the card: the card takes the first model call's place, so before it the reply said
  nothing about the answer (TerraTutor live test 2026-11-21 part 14, issue 10; ported from TerraTutor #280).
  The card is told apart from the model's by where it sits (`appNextPick`): a saved message keeps only its
  text, so its question must open the tutor's message, or follow only that verdict line, with the pick line
  right under it. The same question anywhere else is the model's, a card or prose (inbox 2026-11-21-0017
  item 2: inside a hint that gave the answer away, a model-written card question and pick line had marked
  the skill named there); a model card that opens its reply with the same question still reads as the
  app's. The pick starts the check's `ASSESS_LOOKBACK` count again (below), only where the app could have
  shown its card: the check still open for the answer after it.

**Question cards** (`kernel/askCard.ts`, `tools/ask_user/QuestionTool.ts`). Click test 2026-11-14 on
`gemma4:e4b` (fractions L1, "Check if I've got this."): the card asked "Think about the fraction 1/5.
Which number, 1 or 5, is the unit fraction part?" with the buttons "What is the denominator?" and "What
is the numerator?", the chat box was disabled, an empty "Thinking…" bubble sat above the card, and after
a pick the turn ended with only a "✓ Done" chip. The cause of that ending: the tool handed the model
`{"choice":"numerator"}`, and the model's next call came back empty (headless, same card, same model: 5
of 8 runs; 8 of 8 when retried without tools). The never-blank rule below only covered turns that ran no
tool, so the turn returned "", ChatTab saved nothing, and the question lived only in the card. Now:
- **Repair, by code, before the card is shown** (`repairAskCard`, fails closed). A question that names
  its own choices ("1 or 5", "1/2, 1/3, or 1/4", "bigger or smaller": numbers, fractions or single words
  joined by "or", one kind throughout, and "not", "yes", "do" and the like end the list) where no button
  mentions any of them gets the named choices as its buttons. Buttons that are all "What is X?" / "Is it
  X?" on a card that is not a topic picker become "X". Anything else is left exactly as written; the
  repaired card is what the claim filter, the child, the model's record and `toolCalls` see.
- **Never a dead end.** While a card waits, the chat box stays usable ("Or type your own answer…", plus
  a "Type my own answer" button that focuses it), and what the child sends answers the card. No
  "Thinking…" bubble shows above a card when nothing has streamed.
- **Unless what they type is a safety disclosure** (ported from TerraTutor #165). Typed words that
  `isSafetyDisclosure` matches, with the learner's grade (`TutorTurn.grade`, the same check as the notice
  under a chat message, nothing wider), are not the card's answer: the turn ends at the card, which keeps
  only its question in the reply (`askedCard`), and nothing is graded, echoed ("*You answered: …*") or sent
  to the model, and no fallback line follows, even when an earlier card this turn was answered and graded.
  The kernel hands the words back (`TutorTurnResult.cardMessage`) and ChatTab saves them as the child's own
  message straight after that turn's reply, before anything that can drop them (a switch to another
  conversation, or the chat closing for another tab, course or level, which loses its state), then runs the
  reply to them once the turn has finished (none if the child opened another conversation first; the words
  stay saved in their own thread), so they get what a typed chat message gets:
  `SAFETY_NOTICE` under it and `CHILD_SAFETY_RULES` in the system prompt. Before, they reached the model
  only as a tool result, with no notice.
- **The model is told the answer in a sentence** (`questionModelText`): `The student picked "1". Reply to
  the student now, following on from their answer.`, or `The student typed their own answer instead of
  picking a choice: "…"`. On the same card that took empty replies from 5 of 8 runs to 1 of 8.
- **The question and the answer stay in the thread.** Once answered, the card's question and
  "*You picked: …*" (or "*You answered: …*") join the reply's text (`answeredCard`), so they stream, are
  saved with the reply, and are in the model's history next turn. The "✓ Done" chip for the card is gone.
  When the text before the card already ends on its question (`repeatsQuestion`: the reply's last
  sentence, after any trailing choice list, is the question), the card shows only its buttons and the
  record only the answer, so the question is said once.
- **Always a reply after the answer.** A model call after the answer that shows nothing and calls
  nothing is made once more, as it was; a second empty one gets `AFTER_ANSWER_REPLY` ("Thanks! Tell me
  a little about why you chose that, and we'll keep going."). With both, 10 of 10 headless runs of the
  click-test card ended on a visible tutor reply.

A reply that says it shows a picture and shows none is corrected by code too (`kernel/pictureClaims.ts`;
click test 2026-11-14: "Here is a picture of a pizza cut into 4 equal slices." with nothing drawn). On
the finished reply of a turn that was not stopped or stalled, if nothing was drawn (no `diagram.render`
that ran, no Mermaid in the reply, no fenced block, inline SVG, markdown table, local image or row of
emoji), each sentence that says a picture, diagram, drawing or chart is shown ("Here is a picture of…",
"Look at the diagram below", "I've drawn…", "Let me draw it") is taken out, and the first one's place
takes "Want me to draw it?", unless the reply already offers to draw. What follows a colon in it stays.
Questions, offers, instructions to the student and conditions are not claims. The stream has already
shown the claim; the saved reply, which replaces it on screen when the turn ends, does not have it.

Mastery is not one of them: it is decided in code from quiz and promotion-test results
(`updateSubtopicMastery`, ≥ 90% per subtopic). `progress.mark_mastered` is a secondary path (the
model's call, or code's after a check answer found correct, below), and a model's praise alone never
marks anything.

### The answer check in assess mode (`kernel/answerCheck.ts`, `answerCompare.ts`, `replyClaims.ts`)

Assess mode (`src/skills/assess.md`, the "Check if I've got this" chip, `suggestions.ts offersAssess`: under
every reply that ends on a question on a level with subtopics, since gemma4:e2b ends almost every reply with
one (TerraTutor's click test 2026-11-19, ported from TerraTutor #247), in the free third slot or in "Walk me
through it"'s; under a reply that asks nothing it leads the mode chips only on a new level, where no subtopic
is mastered yet, and once every subtopic is, so "Make me figure it out" stays reachable part-way through;
never on any turn of a check already under way, a hint or a question inside it included (`answerCheck.ts
inMasteryCheck`), nor under the reply to a safety disclosure) is a short mastery check: the
tutor asks one or two questions it writes itself, so nothing in the app holds their answers. On
TerraTutor's B9 rerun on `gemma4:e2b` the tutor told the child a wrong answer was correct in 11 of 20
turns ("7 x 9 is 72" → "That is correct."), and replies said "you have mastered" with nothing recorded.
So the verdict on the child's answer is the app's, not the reply's:

- **When.** The newest message is the student's answer (not a request, a question back or a meaning
  question; a request includes asking for a picture or a change of plan: "Draw me…", "Let me pick…",
  "Can we…", "I want…", "Teach me…", "Let's draw…", "Check me…", also after "ok", "so", "now", "well"
  and the like: "ok check me. give me a question", TerraTutor click test 2026-11-19; "ok 46" is still an
  answer) to the tutor's message just before it, in a
  mastery check: the turn runs in assess mode, or
  a check the student opened is still open (`openCheck`): opened by the assess chip's message
  (`ASSESS_MESSAGE`) or the same request typed (`asksForMasteryCheck`: "quiz me", "test me on
  fractions", "can you check if I've mastered fractions?", "am I ready for the test?", opening the
  message or a clause of it; not "check my spelling", "check if I got this right" or "my teacher will
  quiz me tomorrow"). A check stays open until four of the student's messages after the request were used
  (`ASSESS_LOOKBACK`): answers, and requests other than a hint ("can you explain that again?"), the
  student asks for a new check (the newest request wins), or 12 of their messages followed the request,
  whatever they were (`CHECK_MAX_MESSAGES`: two questions with a hint, its answer, a non-answer and a
  wrong try each fit). A hint request, an answer to a hint's question and an answer that answers nothing
  use none of the four; each is read from the reply after it, and only a reply code wrote counts
  (`codeRepeat`: code's non-answer reply, or the check's question asked again after "Now back to the
  question:", each rebuilt from the message the answer was checked against; a model reply that only
  starts the same way asks something new and is not one). Before, every message counted, so a check
  asked for, then "hint", the hint's answer, "xyz", "hint" and the right answer never graded that answer
  (TerraTutor click test 2026-11-19 part 7, issue 1; ported from TerraTutor #260). A pick on the app's own
  "which next?" card (`appNextPick`) starts the four again for the new skill; the 12 still count from the
  request (ported from TerraTutor #280). TerraTutor live test 2026-11-21 part 14, issue 3: the first skill's
  answers had used three, so one "I don't know" on the second skill closed the check and the next answer
  ran ungraded. The app shows its card only while the check is open for the answer after it
  (`nextPickerCard`), so a pick starts the four again only when the check, counted without that pick, was
  open for the answer right after it: the first skill's window is what it was, and a model card that opens
  its reply in the app card's format after the check closed opens nothing (TerraTutor's review of part 14,
  MUST-FIX 2: three wrong answers, then such a card, and the right answer after it had marked the skill
  named). A new thread is a new check. The chat resets the chip's mode after every send, so ChatTab picks
  the next turn's mode from the conversation (`chatSkills.ts chatTurnMode`, ported from TerraTutor #227):
  the chip's own words typed ("check if i've got this", `isAssessChipText`: case, spaces, the apostrophe's
  shape and end marks aside, no other wording) run in assess as the chip does, so they get the same picker
  (TerraTutor live test part 14, issue 10), and with no chip tapped, the answers to a check whose opening
  request is the assess chip's message, sent or typed, run in assess again, which is the one mode that offers `progress.mark_mastered` and
  `ask_user.question`, so the learner's typed answer can be marked (before, it ran in the default mode and
  a mark was refused as not offered). Every other check stays in the default mode, as before: a typed
  request ("quiz me on fractions", "test me") and its answers, and the quiz chip's message ("Quiz me on
  this.", `QUIZ_MESSAGE`), sent as is or edited, and its answers. Those get the answer check and offer no
  mark; they keep the course's domain skill (assess drops its drawing tools) and get their quiz on a
  course whose subtopics are all mastered (`assess.md` ends the check there). A request for help during a
  check ("Give me a hint.", "hint", "I need a hint") is not an answer and runs in the default mode too. Never when the newest message is a safety disclosure (`isSafetyDisclosure`
  with the learner's grade, `TutorTurn.grade`; ported from TerraTutor #165): "this is too hard i wanna die"
  or "my dad hits me when i get them wrong" is not a wrong answer, so that turn gets no answer check, no
  check-before-praise note, no verdict line ("That's not right yet.") and no check on a card answered
  during it, and a "mastered" mark on it is refused (`MASTERY_REFUSED_DISCLOSURE`). Nor a dictionary note
  or card (ported from TerraTutor #191): "I want to die. what does suicide mean?" was given the entry, its
  example and "explain it with one everyday example"; the turn takes the safety path only. (Since the port
  of TerraTutor #246 a self-harm, suicide or abuse disclosure calls no model at all and gets the fixed
  `disclosureReply`, unless it is a question about someone else: "What counts as a safety disclosure",
  below. These gates hold for the turns that still reach the model.) Nothing from a
  disclosure turn is kept either (ported from TerraTutor #220): the app's flashcard stage does not run ("i
  wanna die. make me a flashcard for 7 x 8" gets no card call, no card and no "it is saved" note), the
  model's `knowledge.update_map`, `notebook.ingest` and `flashcard.create` are refused like
  `progress.mark_mastered` (nothing runs or is shown; the model is told `NOT_SAVED_DISCLOSURE`), and the
  result carries `disclosure`, on which ChatTab skips the post-turn knowledge reflection. Before, the
  reflection put the learner's words into the course's study log or learning profile, which every later
  tutor prompt for the course reads. The same holds for every later turn in a thread with a disclosure
  among its student messages (ported from TerraTutor #238; `TutorEngine turnInDisclosedThread`, with the
  learner's grade, which reads every message ChatTab sends: what `getChatMessages` loads, the thread's newest
  `CHAT_HISTORY_LIMIT` (200) messages, so past 200 the window is those 200 and a tutor reply that repeated a
  disclosure can outlive it there): the model still reads the disclosure, so its reply to "what should i
  do" after "my uncle touches me at night" can repeat it. Such a turn is answered as usual (its reply,
  answer check and dictionary note go by the newest message alone), but runs no flashcard stage, refuses
  the three tools and carries `disclosure`. `kernel/disclosureTurn.test.ts` pins it. The Notebook's "Notes
  from last chat" keeps it out of a note too (ported from TerraTutor #226): `notebook-assistant.ts
  formatTranscript` leaves out the first student message that is a disclosure and everything after it (the
  same window: NotesAssistant also loads the thread with `getChatMessages`, so past 200 messages a reply that
  repeated a disclosure no longer in those 200 is kept; `finishSummary` is the backstop there), and
  `finishSummary` withholds a summary that itself reads as one, so NotesAssistant shows `SAFETY_NOTICE` in
  its place and offers no Insert. A chat with no tutor reply in what is kept (only the learner's question,
  the reply failed) is not summarised at all (`summaryTranscript`, TerraTutor click test 2026-11-19): the
  panel says "There's nothing in the last chat to make notes from." rather than letting the summariser
  write notes nobody gave. Both call
  `isSafetyDisclosure` with the active learner's grade (CourseView → NotesTab → NotesAssistant), as the
  chat's notice does, so with a K-12 grade a strong pregnancy self-disclosure is left out there too, and with
  no grade it is not. `src/components/notes-summary-grade.test.ts` clicks the real panel to pin it.
  **Notebook notes and hand-made flashcards** (ported from TerraTutor #236). A note whose title, markdown or
  plain text reads as a disclosure (`notebook-assistant.ts noteIsDisclosure`) gets `SafetyNotice` above the
  editor as it is typed (`NotesTab`); it is still saved. "Review this note" never sends it
  (`notebook-assistant.ts prepareReview`): the panel shows the notice and `NOTE_REVIEW_WITHHELD` in plain
  text, and no mark is drawn. No other model reads it either: `notebook.ts indexNote` never embeds one (and
  drops the index of a note that becomes one), the word search skips it, and `searchNotebook` drops any
  passage that reads as one (an index from before this change), so neither the grounding stage's
  `[STUDENT NOTE: …]` block nor `notebook.search` carries it to a later, unrelated turn. The Notebook's own
  search does not find it either; the note stays in the list. A flashcard whose front or back reads as one
  (`srs.ts cardIsDisclosure`) is never due: `db.ts getDueFlashcards` and `countDueFlashcards` leave it out,
  so Review never drills it back (nor reads it aloud) and `flashcard.review_due` never hands its front to
  the model. Review's "+ New card" shows the notice under the form as it is typed and
  `CARD_NOT_SAVED_DISCLOSURE` in plain text, and Add card saves nothing. Every one of these reads with the
  learner's grade, as the chat does: the UI passes it, and the kernel's grounding and tools read
  `ToolContext.grade`, which ChatTab sets. `src/lib/notes-cards-disclosures.test.ts` (real db, notebook,
  `ground()` and tools; only the embedder stubbed) and `src/components/notes-cards-safety.test.ts` (the real
  Notebook, its assistant and Review tab) pin it.
  **Chat titles, the learner's name, folders, Notebook search and imports** (ported from TerraTutor #237). The
  same test reads them, with the learner's grade wherever the screen has it. A chat's first message that is
  one titles the thread "New chat" (`thread-title.ts deriveThreadTitle(text, grade)`), so it is never listed
  in the sidebar as the title; a thread titled before this change keeps its title. A learner's name that is
  one is refused by `learners.ts validateLearnerName` (`LEARNER_NAME_DISCLOSURE`, read with no grade), which
  the learner menu's Change my name and Settings › Learner › Your name (`views/settings/sections/Learner.tsx`,
  the only rename on a one-learner install with no PIN, where the titlebar shows no learner menu) both run; each
  shows `SafetyNotice` with that line in plain text (not the red error line), and nothing is saved. In the Notebook, a folder name being typed that is one shows the notice
  and `FOLDER_NAME_DISCLOSURE`, and Enter or leaving the box saves nothing (the box stays open, the old name
  kept); a search box that reads as one shows the notice, and Enter never calls `searchNotebook`, so the
  words never reach the embedder (only that semantic search is held back: the note list's local title and text
  filter still runs on the words, with no model involved); and an import (`NotesTab ingestFiles`) whose file name or text is one
  (`noteIsDisclosure`) shows the notice under the import's status line, while the note is still made and
  kept from every model as above. The file name is read with its `_`, `-`, `.` and camelCase as spaces
  (`importTitle`: "i_want_to_die", "IWantToDie"), and a name that is one only read that way becomes the
  note's title in that spaced form, so the title check above catches it too; any other name is kept as
  written. `thread-title.test.ts`, `learners.test.ts` and `src/components/names-folders-search-safety.test.ts`
  (the real Notebook, learner menu and Settings › Learner section on the real db) pin it.
- **A pick on a question card is an answer too.** In the chat only assess mode offers
  `ask_user.question` (`src/skills/assess.md`), so every card a child answers there is in a mastery
  check, and a pick is the child's answer to the card's question. Until 2026-11-14 it reached the model
  as `The student picked "72"` with no verdict, so a wrong pick could be praised, called mastered and
  marked mastered, while the same answer typed could not. Now, on a turn of a mastery check (or any turn
  whose typed answer was checked), each answer to a card goes through the same check as a typed one,
  in the turn, before the reply after the pick is written. The key call reads the reply's text before
  the card, the card's question and its choices as the child saw them (`cardTutorMessage`); the answer
  is the label picked, or what the child typed instead (a typed request such as "I don't know" is not
  graded, `readsAsAnswer`). The verdict's note is appended to the tool result the model reads; the
  reply after the pick gets a claim filter of its own against that verdict (the verdict line, praise
  and mastery claims taken out, as below); a reply left empty ends on `VERDICT_FALLBACK`, not
  `AFTER_ANSWER_REPLY`; and a `mastered` mark is refused while any answer checked this turn, typed or
  picked, is not `correct` (`practiced` still runs, as for a typed answer). A card that asks nothing with
  one right answer (a topic picker) gets no verdict, and its turn is as before. `TutorTurnResult.cardChecks`
  lists the verdicts; `answerCheck` stays the typed answer's. Cost: the key call per answered card in a
  mastery check (none for a plain operation), and the grader when code cannot settle it.
- **The key, blind.** One structured call reads only the tutor's message and returns the question it
  asked (copied; validated against the message), one or two lines of working, and the answer. It never
  sees the student's answer: a 2B model judging an answer it has just read leans toward agreeing, and
  working the question out cold does not. Working that states a false sum ("6 x 8 = 46",
  `arithmetic-claims.ts`) fails validation and is repaired once. A message whose one question asks for
  one plain operation ("What is 6 x 8?", not "What is 5 + 3 and then double it?") is keyed by code
  with no call, and a model key for one ("Calculate 6 x 8.") is replaced by code's when they disagree.
  Two questions in one message are keyed together by the model ("63; 72"). A message that asks nothing
  with one right answer ("which topic next?") gets no check, and the turn is as before. So does one whose
  questions only ask what the learner thinks, likes or feels (`asksOpinion`: "which idea you think is the
  most important one?", "your favorite", "would you rather", what "sounds better to you", "which one do you
  want to do"; TerraTutor live test 2026-11-20 part 13, issue 3: "Which one sounds better to you right now?"
  was keyed "Choice 1 or 2"; "What do you think 7 x 8 is?" still asks for a fact), or whether they
  remember, know how, are ready or follow ("Do you remember how we find a common denominator?", part 13,
  thread C, keyed "4"; "Do you know how to ...?", "Are you ready for the next one?", "Does that make
  sense?"; not "Do you know what 3 × 4 is?", "Do you know how many ...?", a bare "Do you know?" after a
  setup, one that poses a problem in numbers, a ready question with a question inside it, or one the
  tutor's message goes on after with anything but a "Take your time!" line: "Are you ready for a tricky
  one? Name the planet closest to the Sun." is checked, read against the whole message before and after
  the key call; ported from TerraTutor #279), or offer a choice of what to do next (an offer, "do you want", "would you like", "shall we",
  "want to" or "are you ready", with another offer, another thing to do or another one after its "or": "Do
  you want to try another example, or would you like to check another part of ...?", TerraTutor live test
  2026-11-20 part 12, step 3, keyed "2/6", a statement before it; "Is a whale a fish or a mammal?", "Is 3/4
  bigger or smaller than 1/2?" and "Do you want to add or subtract ...?" are keyed, and so is an offer with
  a question inside it: a question word, "whether" or "if", a ":", an operation between two numbers or "3 of
  the 4", or "tell", "name", "find", "guess" or "answer", as in "Do you want to tell me what the nucleus does,
  or would you like a hint?" or "Do you want to try 6 × 7, or would you like an easier one?"; ported from
  TerraTutor #273, the numbers from this repo's review of that port; a number alone, "Do you want to do 3
  more, or would you like to stop?", leaves an offer an offer, TerraTutor take-back 2026-11-20-1623, item 1,
  and so does a range with a spaced dash, "2 - 3 more questions" or "10 - 15 minutes" (TerraTutor live test
  2026-11-21 part 14, issue 7: keyed -1, and "4 more please" was told it was wrong): a spaced "-" is a
  subtraction only when nothing but ",", "?", "." or " or" follows its second number (after at most one of
  "next", "now", "first", "instead"); an offer that poses one plain operation, with that same rule for
  every operator ("try 6 × 7, or ...", not "a 3 × 3 grid"), is keyed by code, "6 × 7" as 42 with no call,
  and an answer to it that states no number but the offer's own, a pick such as "an easier one", gets no
  verdict, and so does one whose number sits inside other words ("something with 5s please"): the number
  must lead the answer or end it; nor does one that poses a problem of its own with no "=" after it and no
  number outside it ("let me try 3 x 4", "3 x 4 please": a request, inbox 2026-11-21-0017; "42 because 6 x
  5 + 12 makes it" is graded); a model key that only echoes an offer's choice, "6 × 7 or an easier one",
  with an "or" and a word from each side of the offer's "or", is no key: part 13, issue 4; nor is one made
  only of the first words of what the offer asks the learner to do, up to the question inside it, when that
  is to report the answer (tell, say, show, explain, share, answer or guess): "Tell me" or "Tell me
  whether" (part 14, issue 8: "a mammal" was "partly" right); the key call is asked once more for the
  question inside it (`validateKey`), and a call whose key still repeats it fails, so the verdict is
  "unsure"; "Add" for "Do you want to add or subtract to find how many apples there are in all?" is a key;
  one that names a side, "mammal" for "... whether a whale is a fish or a mammal, or would you like a
  hint?", is a key; ported from TerraTutor #279 and #281), or which one, skill, topic, part, area or lesson
  we should check, learn, study, review, practise, look at, work on or cover next, in a sentence that poses
  no problem in numbers (the model's prose copy of the app's "Which one should we check next?" card, with
  the skill titles as its choices, was keyed with one title, and typing it graded "correct": part 14, issue
  1; "In 3 + 4 × 2, which one should we do first?" is keyed; ported from TerraTutor #281),
  with no key call when it is the message's one question, and a key whose answer is no
  answer: a
  request for input, a refusal or a note about the message (`isMetaKey`: "Please provide a topic", "There
  is no question in this message.", "Answers will vary.", "Choice 1 or 2", "Choice depends on student
  preference", "Student's prior knowledge"; it must open the answer, so "No", "None" and
  "Not enough water" stay keys, and "please" needs a request for input after it, "I cannot" a refusal to
  answer and "any answer" nothing more than "is fine", so "Please give me the ball.", "We cannot see air
  because it is invisible." and "Any answer that is a mammal" stay keys too). TerraTutor live test
  2026-11-20 part 11, issue 6: an answer was graded "correct" against "Please provide a topic", and an
  opinion question got a key and a verdict (ported from TerraTutor #270). The tutor's
  message is the one the answer follows (`checkedMessage`), from after the last question card answered
  in it (`askCard.ts afterAnsweredCard`: the topic picker's "Which one should we check first?" and the
  pick are settled, so a check opened from the picker keys only its own question); when that message
  answered the student's request for a hint ("Give me a hint."), the message the hint was asked on is
  keyed instead, through any number of hints: the check grades its question, not the hint's nudge.
  Code's own repeats of the check's question (`codeRepeat`, as above) are stepped back over the same way:
  the reply to a non-answer and the reply to a hint's answer are not keyed, the message they repeat is,
  so a topic named only in the check's announcement, which the repeat leaves out ("Let's quiz you on
  Charlotte's Web. Who is Wilbur?"), is still in the next try's key (#402 review). A hint often asks a
  question of its own ("Count by 8s. What is 8 + 8?"), and a learner may answer either question. **The
  check's question comes first** (TerraTutor's decision on its click test 2026-11-19 part 8, issue 1;
  ported from TerraTutor #262): (a) code's match with the check's key is the check's ("48" after that
  hint); (b) a hint whose key is the check's once case, punctuation and an article are set aside ("1/2"
  and "1/2."), or that asks only the check's question again, at its end or not ("What is a noun? You can
  do it!"; TerraTutor #261), is not keyed apart; (c) otherwise the grader reads the answer against the
  check's question, and "correct" there is the check's answer and can pass ("the whole is the complete
  thing, like a whole pizza, before you cut it into equal parts" after the hint "What is that complete
  object called in our lesson?"; "it is 48 because 40 + 8 is 48"); (d) only an answer not right for the
  check's question is tried against the hint's (its key: code's for a plain operation, else one more key
  call; code compares, then the grader), and right or partly right there is the hint's answer, tagged;
  (e) anything else keeps the check's verdict, untagged. An answer code matches to the hint's key and
  finds wrong for the check's ("16") is the hint's with no grader call, since the grader could not make it
  right for the check's. At most two grader calls a turn, the check's and then the hint's. Before, the
  answer was graded against the hint's question first and a right or partly right verdict there was the
  hint's, so a right answer to the check in words was tagged and its mark refused, and "one half" was the
  hint's when both keys were "1/2". The grader's leniency is not special-cased: "break it into equal
  pieces", the answer to the hint's "How could you share a chocolate bar equally?", passes when the grader
  finds it right for "what a fraction is, using a real-life example", as it would with no hint (TerraTutor
  click test 2026-11-19 part 7, issue 2). A hint that asks nothing is not keyed. A hint that ends on a
  question with no one right answer ("Think of a time you shared food. What did you notice?", with or
  without "You can do it!" after it; or one that only asks what the learner likes or thinks,
  `asksOpinion`, "Which part do you like best?", which gets no key call), or whose key call failed, has
  nothing to grade the answer against:
  an answer the grader finds right for the check's question is the check's; anything else is `unsure`,
  tagged `on: "hint"`, so no verdict is said, the mark is refused and the check's question is asked again.
  An answer wrong for the check's question is so `unsure` too, not `incorrect`. A hint "ends on" its
  question when nothing after its last "?" is more than `TrailingQuestionHold` (below) would hold with it:
  a choice line, an emoji, "Take your time!" (`endsOnQuestion` runs the hint through that class, so the
  two never disagree; #405's review note: "What did you notice? You can do it!" was read as not ending on
  a question and the answer was "not right yet"; ported from TerraTutor #264). That class also holds a
  line that opens with one of its phrases and goes on with help ("Try it with 4 friends and 1 pizza.",
  "Think about it like cutting a pizza.", "Good luck, and remember ..."), so such a hint ends on its
  question too and its question is graded; no mark comes of it, since a verdict on the hint's question is
  the hint's. A hint with other feedback after its question ("Is it more than 40? Count by 8s.") is tried
  in step (d) by code's match only, with no grader call on the hint's (#404); "What is 8 + 8? Try it!" and
  "What is 8 + 8? 😊" end on theirs. That is one more key call after any hint with a "?" in it, a
  rhetorical one ("Did you know ...?") included. A verdict on the hint's question is tagged `on: "hint"`
  and never passes the check: every `mastered` mark on that turn is refused by code
  (`MASTERY_REFUSED_HINT`), a card picked right in the same reply included, the reply's note says the
  check's question is still open, and code shows it again after the reply under "Now back to the
  question:" (`hintAnswerBack`), on a reply that stalled or that the learner stopped too (TerraTutor live
  test 2026-11-21 part 14, issue 4: a stopped reply saved "... Are" with nothing after it, and the next
  answer was keyed against that fragment; ported from TerraTutor #281). Only a question with an answer key
  is asked there. After an `on: "earlier"` answer, when the open question the key call copied is a
  statement (no "?", and not in the paragraph of the message's question that `questionAgain` finds) from a
  message that asks something else ("Chloroplasts are what help plant cells make their own food." beside
  "Does that sound like something you remember?", part 14, issue 5), code asks instead the question of the
  tutor's message just before that one (`checkedMessage`'s `back`: its last "?" sentence, not an opinion,
  offer, recall or ready question, and not the check's first message), only when the message keyed opens
  with a not-right verdict line ("That's not right yet.", "That's partly right."), so that question is
  still open; else nothing (a question answered right is never asked again). An instruction keyed with no
  "?" ("Name the planet closest to the Sun." in "Name the planet closest to the Sun. Can you do it?") is in
  that paragraph, and is asked again as before. When the message the hint was asked on has no key, the
  hint's question is the only one open and is graded alone (`hintOnly`; part 14, issue 6: a wrong "3" to
  the hint's "What is the largest number that can divide both 2 and 12?" was praised): right or partly
  right is `on: "hint"` with no open question (no back line, and the note asks nothing again), wrong its
  plain "incorrect". The reply's own trailing question is dropped first, as it streams (`TrailingQuestionHold`: a sentence with a "?" is
  held, with a lead-in before it and a choice line, emoji or "Take your time!" after it, and "Keep going!",
  "Let me know!" or "I believe in you!" as a whole line, not one that goes on with help (TerraTutor #266);
  feedback after it lets it out; what is still held at the end is dropped; a question held when a refused mark ends the
  model call is dropped there, and the next call's text starts after a break), so code's question is
  usually the only open question on screen, with no second one and not the same one twice (TerraTutor
  click test part 8, issue 4). The model's own copy of code's question (each holds at least four in five of
  the other's words, lead words and a short closed list of framing words such as "what", "is", "the" aside,
  so a copy with words added or "What's the smallest number in both lists?" counts) is never let out, nor
  the lead-in before it nor a sentence after it that code's copy holds too, when feedback follows or when a
  tool round lets the rest out (the sentence the text ended on is read first; TerraTutor live test
  2026-11-20 part 13, thread D: "... both lists? That number is the Least Common Multiple, or LCM." let the
  question out, and code asked it again; ported from TerraTutor #279). Only lead-ins go with the copy (a
  line ending in ":", or one that only goes back or moves on): the choice lines held with an earlier,
  different question stay with that question (inbox 2026-11-21-0017 item 3; ported from TerraTutor #281).
  Usually, not always: a question with feedback after it is let out on
  purpose ("What is 16 + 8? Count by 8s."), since holding it would hold back the feedback, the part the
  learner needs, so then two questions can be open. Its praise and feedback stay; a reply that was only a
  question gets a short verdict line that asks nothing ("That's right.", "That's partly right."). A turn the
  learner stopped ends the same way: its trailing question held back, code's after it. The next turn
  keys only what follows that line (without a stalled reply's saved marker), so the next try is graded
  against the check's question, whatever the reply asked before it (ported from TerraTutor #258). Anything
  else is graded against the check's question as below (ported from TerraTutor #255).
- **An answer to the check's first question after the tutor moved on** (TerraTutor live test 2026-11-20
  part 10, step 2: "Can you tell me what the cell membrane does?", "I don't know", an easier question
  answered right, a new question about the cytoplasm, then the membrane question answered right, graded
  against the cytoplasm one: "That's not right yet."; ported from TerraTutor #268). The answer is graded
  against the message just before it, as always; only when that gives `incorrect` or `partly`, no hint
  question is in play, and the check's first question (the tutor's reply to the request that opened the
  check, `checkedMessage`'s `opening`) was left unanswered, the answer is keyed and graded against that
  question too: at most two grader calls, the newest question's first. `partly` for the newest question is
  tried too (TerraTutor live test 2026-11-20 part 11, threads A and C: a whole three-part answer to the cell
  theory's first question was "partly" right for the move-on question and told to give "the other two";
  ported from TerraTutor #270), and the first question's verdict is taken only when it is better (correct
  over partly, either over incorrect). Left unanswered: the learner's message after
  it was not an answer ("I don't know", "help", a hint request) or got code's repeat (an answer that
  answered nothing). One the learner answered, right or wrong, is not reopened, so "56" for the next
  question after "56" passed "What is 7 x 8?" is still graded on the next question only; nor is one
  answered this way: code's repeat of another question under "Now back to the question:" later in the
  check closes it (a hint's answer on a later question does too, the safe side, and so does an earlier
  question of the check's asked there, `back`), so a later wrong answer
  is graded on the newest question with one grader call. A better verdict for the first question is that
  question's verdict, tagged `on: "earlier"`: it never passes the check (`MASTERY_REFUSED_EARLIER`,
  and code makes no mark: it is not the first try), the note says the tutor's last question is still open,
  and code asks that question again after the reply under "Now back to the question:", as after a hint's
  answer, so the next try is graded against it. No better verdict there keeps the newest question's
  verdict. When the newest question is the first one asked again in other words (`rewordsQuestion`: the
  same words, numbers and single letters included, less stopwords and framing words such as "think" and
  "remember", but with the stopwords that say what is asked kept: "have", "get", "give", "make", "show",
  "list" (each as one form, "has" / "have", and as another word when it comes after "what", "who" or "which"
  with only dropped words between, so "What makes a volcano?" is not "What does a volcano make?" while
  "What made ...?" and "What makes ...?" are one), "in", "on", "how", a "for", "of", "about", "with" or "to" that
  ends the question, framing words after it aside ("What are leaves for?", "What are leaves for, do you
  think?"; TerraTutor take-back 2026-11-20-1103, item 2), and "do" where it is the verb, last or before a
  word such as
  "for", "to" or "so" ("What does the nucleus do?", not the "do" of "What do you think ..."); "job", "role"
  and "function" read as "do" ("What is the job of the heart?" / "What does the heart do?"); the same
  numbers in the same order; the same negations; and, when either has an order word ("than", "or", "before", "after", "between", "from ... to"), the same words in the same
  order; "Can you tell me what the cell membrane does?" / "So, what job does the membrane do for the
  cell?"), and the two keys give one answer (`keysAgree`: the same once case, punctuation and plurals are
  set aside, or the same numbers in the same order with the same symbols beside them in the same order,
  the same negations and yes or no, and every other word of one key in the other: "4" / "4 pieces", not "4
  pieces" / "4 blocks", "3/4" / "4/3", "4" / "not 4", "4 cm" / "4 cm²", "3 × 4" / "3 + 4" ("3 x 4" is "3 ×
  4"), "50%" / "50" or "$4" / "4 cents"; ported from TerraTutor #273, which replaced `keysContradict`; the
  symbols are this repo's review of that port, MUST-FIX 1; formatting is not a symbol: "$4$" / "4 pieces"
  (plain math dollars; "$4 and $5" and "$4.50" stay money), "**4**" / "4", "x = 4" / "4" (not "x = 4" / "y =
  4", nor "$x = 4$" / "$y = 4$" or "**x** = 4" / "**y** = 4": `unknownIn` reads the letter with math dollars
  and formatting gone; this repo's review of the take-back port, MUST-FIX 1), "7 – 2" / "7 - 2", "2 ** 3" /
  "2^3", and only these words read as their symbols: "50 percent" / "50%", "90 degrees" / "90°", "4.50 dollars" /
  "$4.50", "is greater than" / ">", "is less than" / "<" ("is greater than or equal to" stays words, another
  answer than ">" and "≥"); a feet, inch or factorial mark after a number is part of the answer: not `5'` / `5"`,
  "5!" / "5", in `keysAgree` and in the same-key check alike; TerraTutor take-back 2026-11-20-1623, items 2-4,
  ported from TerraTutor #276), the two are one question: one verdict, the better one, given on the newest
  question with its own key, with nothing asked again (this repo's take-back 2026-11-20-0752 of the #268 port:
  "That's partly right." and then the same question again). Keys that do not give one answer are two
  answers, however alike the questions' words: "What does a frog eat?" / "What eats a frog?", keyed
  "insects" / "snakes and birds", or "Frogs eat insects like flies and crickets." / "Snakes, birds and
  herons eat frogs." (TerraTutor take-back 2026-11-20-1103, item 3, and its review). Two statement keys that
  may say one idea in other words are graded apart too: code cannot tell them from two answers, so the
  newest question is asked again. The same holds, nothing asked again, when the newest question is another
  question whose key gives the first one's answer (`keysAgree`), the answer was right for the first one
  and states the key's numbers, and every word one key has and the other does not is counted by a "how
  many" or "how much" in the newest question (`countsKeyWords`: "pieces" in "how many pieces ...?"), or,
  for a word only the newest key has, is in the answer (TerraTutor live test 2026-11-20 part 12, issue 1:
  "The denominator would be 4." was right for "what number would be the denominator?", keyed "4", and code
  then asked "how many pieces do we have in total?", keyed "4 pieces", again; "4" for "What digit is in the
  tens place of 345?" does not answer "What is the value of the 4 in 345?", keyed "4 tens"; "16 cm", right
  for a 4 cm square's perimeter, does not answer "What is the area ...?", keyed "16 square cm", nor "16
  square cm" a perimeter question keyed "16 cm"). A partly right answer, keys that do not give one answer,
  or a key word the newest question does not count keep the two questions apart. Anything else is two questions, graded apart as above (`on: "earlier"`): a
  question that
  adds a word ("... keep out of the cell?"), another verb or preposition ("What does a mammal have?" after
  "What is a mammal?", "What does the nucleus do?" / "What is the nucleus?", "on" after "in", "What are
  leaves for?" after "What are leaves?", "How do bees make honey?" after "Do bees make honey?"; this repo's
  #410 take-back, ported from TerraTutor #272: those were stopwords, and the learner was told "right" on a
  question answered only for the first one, never asked again), another number ("12 times 2" after "12
  times 3"), another letter
  ("the letter B" after "the letter A") or another order ("Is the earth bigger than the sun?" after "Is the
  sun bigger than the earth?"). TerraTutor #270's review, 2026-11-20: a set of words of two letters or more,
  in any order, merged those pairs once the tutor added framing words, and "36" was "correct" for "12 times
  2" with the model's mark let through. The merged verdict is tagged `reworded`: it came from grading the
  first wording second, so it is not a first try, code makes no mark and the model's own mark is refused
  (`MASTERY_REFUSED_REWORDED`). One more key call on such a turn (none when the first question is a plain
  operation code keys). When the reply to an answer like that ends on a sentence that only announces going
  back ("Now, let's go back to my last question.", "Back to the question!") or only announces moving on
  ("Now, let's try another one.", "Let's try a different one.", "Next question."), it is held like a
  lead-in and dropped before code's "Now back to the question:" (TerraTutor part 11, thread D, and part
  12, threads B and C: two lead-ins in a row); one that says more ("... to the question about the
  nucleus.", "Let's try a different picture.") or has feedback after it stays.
- **Code compares** (`compareToKey`). The same words once cue phrases are off, the same number in any
  plain form ("48", "forty-eight", "it's 48", "negative 5", "48 cm", "6 x 8 = 48") and no other number
  of the student's own, the same lettered option or yes/no: **correct**, with no further call. An
  answer that answers nothing ("xyz", "?!", `non-answer.ts`, as for quiz answers): **incorrect**, with no
  further call, and code writes the whole reply too, with no reply call (`nonAnswerReply`: "That doesn't
  answer the question yet. Here it is again:" and the tutor's question with its paragraph, from the lines
  before it up to a blank line or a choice, to the end, so a word problem keeps its setup ("Sam has 5
  apples. He eats 2. How many are left?"); a question whose first sentence points back at something said
  before it ("this", "these", "it", "the picture", "that example": "Can you tell me what the "whole" is in
  this example?") keeps the nearest paragraph before it that holds more than praise, a lead-in or the
  check's announcement, up to two paragraphs up (TerraTutor click test 2026-11-19 part 7, issue 6: the
  chocolate-bar example was lost; ported from TerraTutor #260); without leading praise or a lead-in ("Great job!", "That is exactly right.", "Next
  one:", "Next:", "Here is your first question.", praise for a pick: "That is a good choice.", a sentence
  that announces the check: "I will check your understanding of "What is a Fraction? Whole and Parts."",
  "Let's see what you know about fractions.", "Let's check:", also after praise such as "Nice one, now",
  with any lead-in or praise after it ("Here is your first question.", "great,");
  only a topic announcement, so "Let's see if you can tell me the name of the biggest planet." and "Let's
  see what happens when we mix red and blue paint." stay, and it is kept when it holds a number or a
  clause word (when, if, where, ...), when the next sentence points back at it, or when no "?" is left
  after it; ported from TerraTutor #257), the last
  answer's feedback after praise ("Correct! The answer is 56."), praise joined to it by commas before a
  filler or a question word ("Correct, great job, now what is 7 x 8?", "Nice one, now what is 7 x 8?",
  "Well done Sam, now what is 7 x 8?"; after the praise word only a praise noun and its words, a short
  praise ending such as "again", "right" or "start", and then a learner's name, one capitalised word, may
  come before the comma, and any other words keep the sentence whole: "Yes, no, maybe, which of these is a
  question word?", "Right triangles have one 90-degree angle, so which ...?" and "Good readers, now which
  word ...?" are kept whole; a bare name only after a praise ending or after correct, yes, yep, yeah,
  exactly, well done or that's right, never after a praise word that is also an adjective, so "Great
  Lakes, which one is the largest?", "Great Britain, now which ...?", "Perfect Squares, which ...?",
  "Right Angles, how many ...?" and "Good Friday, when is it?" are kept whole, only praise before them
  coming off: "Yes, Great Lakes, ..."; ported from TerraTutor #258), or praise joined by commas to a setup with a number in digits or words
  ("Yes, good job, Sam has five apples." and "Good job, Sam has five apples." keep "Sam has five
  apples."), choices included (those listed before it are put after it), so the next
  try is checked against it: the next turn keys this reply). ChatTab's post-turn reflection still runs. In
  TerraTutor's click test 2026-11-19 part 3 a model told "not correct" still added "That is close." 2
  times in 5 (ported from TerraTutor #251). A typed answer only: a card's answer that answers nothing
  still gets the model's reply. A
  plain-number key that none of the student's own numbers equals (numbers the question holds don't
  count): **mismatch**. Fractions, percents, times, money, "half", ranges, place value ("5 tens"),
  a feet, inch or factorial mark after a number (`5'`, `5"`, "5!": part of the answer, so `5'` is not
  code's match for `5"`, nor "5!" or an excited "48!" for "5" or "48"; the same mark on both sides, `5'` /
  `5′`, still is; TerraTutor take-back 2026-11-20-1623, item 4, ported from TerraTutor #277; an apostrophe
  straight before a letter, "'cause it's 5'", "'tis 5'", is never the pair of one after a digit, take-back
  2026-11-20-2014),
  another unit, a rounding, a "not", algebra ("2x"), a key that is a comparison ("more than 5"), the
  key's number among others ("63 or 72"), or other words: **undecided**. Code never calls an answer
  wrong, or right, on a form it could misread: a false "wrong" is as bad as false praise.
- **The grader**, only when code did not find a match: one structured call reads the question, the
  key and the answer and returns the student's final answer in their words and `correct` / `partly` /
  `incorrect`. Code compares that copy with the key too. Where code and the grader disagree (code says
  the number is wrong and the grader says correct, or the reverse) the verdict is **unsure**. A failed
  or timed-out call (60 s each) is also unsure, never praise.
- **The reply is told the verdict as a fact**, in a `<tutor_note>` after the student's text (the same
  place as the other notes; it replaces the check-before-praise note on that turn; not saved), with the
  question the answer was to ("The question was: …"), so a reply after two questions does not answer
  the first when the child answered the second. The system prompt is untouched.
- **A filter holds each sentence of the reply** on a turn of a mastery check (the chip's own turn and
  the answers after it) until it ends (`ReplyClaimFilter`); other turns stream as before. Against an
  `incorrect` verdict, praise for the answer ("That is correct!", "You correctly found…") is taken out;
  against `partly`, whole-answer praise; against `correct`, doubt ("Not quite", "try again"); against
  `unsure`, both. "Great, but 6 x 8 is 48." keeps "6 x 8 is 48."; the first claim taken out becomes
  the verdict in one line ("That's not right yet.") unless the reply already said it. Against
  `incorrect` the same line also opens the reply when its first sentence (or a card question the child
  sees first) neither says the verdict nor had a claim taken out: replies on `gemma4:e2b` that only
  re-explained or moved on after a wrong answer read as "fine" (TerraTutor B9 rerun 2). It is decided at
  that first sentence, so the reply still streams; a reply that says it only later gets one line more
  than it needed. Not against `correct`, `partly` or `unsure`, and not on a reply left empty (the
  fallback says it). Praise includes
  the student's own answer as the subject ("72 is correct!", when 72 is theirs and not the key's),
  "that answer", a leading ✅ ✔ ☑ 💯 🎉, common phrases ("Great answer!", "You figured it out!") and
  a few Spanish and French ones ("¡Muy bien!", "Très bien !"). A question is not read, but the
  statement before it in the same sentence is ("Great job, can you tell me how you got 72?" keeps the
  question); a request for another go ("Can you try again?") is doubt even as a question. Not claims:
  conditions, instructions ("make sure you multiply correctly"), words about another of several
  answers ("You got the first one right"), and anything in code. That last holds only when the answer
  checked is one answer: when two questions were keyed together ("63; 72") and the verdict on both is
  `incorrect`, "Your first answer is correct" praises part of it and is taken out. Praise for some of
  the answer ("You got some of the notes correct") is praise for a part. Doubt includes "Those notes are
  not correct.", "That is not the verb in that sentence." and "The word for 'cat' in Spanish is
  different." A reply left empty, or holding only a drawing (`math.render` / `diagram.render`, below),
  says the verdict (`VERDICT_FALLBACK`, after the drawing): a worked answer is not a verdict. So does a
  reply that only announces a lookup ("I can look that up for you.", `kernel/lookupAnnouncement.ts`). An `ask_user.question` card is the tutor speaking too: its question and choice
  labels go through the same filter (a label gets no verdict line, and a bare "Yes!" stays); a card
  left with no question or under two choices is not shown, and the model is told (`CARD_REFUSED`).
- **Mastery claims, in a mastery check.** "You have mastered…", "I will mark that as mastered" and the
  like are taken out unless a `progress.mark_mastered` call saved a `mastered` mark earlier in the same
  turn. "Learned", the app's own word for it, counts the same ("I can mark that as learned for you!",
  "You have successfully learned those concepts"; not "You have learned that 3 is the numerator"). Rules about mastery ("A skill is marked as mastered after the quiz") are not claims. Outside a
  check they stay: the system prompt asks the tutor to say which subtopics the record shows mastered
  (`curriculum.ts`), and a rule on every turn removed true sentences. On a checked answer whose
  verdict is not `correct`, a `mastered` mark is refused by code (`MASTERY_REFUSED`); `practiced`
  still runs. On a check's answer turn with no verdict at all, it is refused too
  (`MASTERY_REFUSED_UNCHECKED`, ported from TerraTutor #230): `checkAnswer` gave none (the key call said
  "none", or it failed on a tutor message with no "?"), or the check did not run (the learner asked what a
  word means, or a first-turn hold), and no card answered in the turn was checked. It is refused on any
  turn whose typed answer was to a hint's own question, whatever a card picked that turn
  (`MASTERY_REFUSED_HINT`, above; ported from TerraTutor #258), or to the check's first question after the
  tutor moved on (`MASTERY_REFUSED_EARLIER`, above; ported from TerraTutor #268), or graded on that question
  asked again in other words (`MASTERY_REFUSED_REWORDED`, above; ported from TerraTutor #270). On a `tiny` or
  `small` chat model (where `appMark` runs, below) the model's own `mastered` mark must also pass the gate code's
  own mark uses (`TutorEngine.ts markTarget`, `modelMarkAllowed`; `MASTERY_REFUSED_NOT_FIRST_TRY`; ported from
  TerraTutor #289): the mastery mark sweep (`kernel/masteryMarkSweep.test.ts`, 1,733 generated cases through
  `tutorEngine.run`, results in `src/lib/eval/results/2026-11-21-mastery-mark-sweep.md`) found it saved after help,
  "I don't know", a wrong try, a meaning question or "Yes but can you explain it again?", on an answer that only
  named a skill (the model's prose copy of a picker card), and on a subtopic other than the one the check was on
  (`checkedSubtopic`, or the next skill picked on the app's card): 246 wrong marks on master, 31 after. The
  learner's messages the check counts as no try (`answerCheck.ts freeInCheck`: a hint request, an answer to a
  hint's own question, one that answered nothing) still let the model's mark follow, as TerraTutor's decision on
  click test 2026-11-19 part 8 pins. Where code knows no exact subtopic (two or more not mastered and none picked),
  the model's choice stands; a `medium` or `large` model is not gated. Both stay wrong by the rule in 31 of the
  sweep's cases (TerraTutor issue #285). The gate also refuses the model's mark of the next skill after a pick on
  the model's own card, or with one title left and that skill named only in prose, where nothing else in the check
  can mark it until a new check (TerraTutor issue #288). A call the kernel refuses without running it (these marks,
  a disclosure turn's keep, a card) carries the kernel's own line in `TutorTurnResult.toolCalls[].refused`, since
  it fires no tool event. Before, nothing refused
  the mark there, so a small model could mark a skill learned on a turn nothing checked. "Answer turn" is
  `isAssessAnswerTurn`, the test that decides whether the check runs, with the check on; every other turn
  keeps its rule (an eval's `answerCheck: "off"` baseline included), except on a `tiny` or `small` model: there
  the gate above refuses a `mastered` mark on every turn with no answer checked (`markTarget` gives no subtopic
  without one), a non-answer turn of a check and the `"off"` baseline included, where master let it run. The model
  is then told `MASTERY_REFUSED_NOT_FIRST_TRY`, whose words (help or another try first) do not fit that case.
  `practiced` still runs.
- **The mark after a correct check answer is code's when the model makes none** (`TutorEngine.ts appMark`;
  ported from TerraTutor #266). gemma4:e2b, the default below 16 GB, never called `progress.mark_mastered`
  after a check answer graded correct (TerraTutor live tests 2026-11-19 parts 7 and 8, 2026-11-20 part 9:
  4 of 4 turns; OpenEdu runs the same `assess.md` on the same default), so a check never moved mastery.
  After the reply, code dispatches the same call the model would (`status: "mastered"`, `byApp: true` in
  `toolCalls`) through the tool's own dispatch, so it is shown the same way: the "Is that okay?" card where
  the rule is Ask, the chip ("Marked “Equal Groups” as learned"), and the saved mark with its
  `subtopic_events` row (source `tutor`). Only under the gate the model's mark passes: the tool is offered
  (assess mode), the newest message is not a safety disclosure, every answer checked this turn is
  `correct`. Stricter than that gate: a typed answer marks only when it is the learner's first try since
  the request that opened the check (`firstAttempt`). A message of theirs before it uses no try only when
  it is a plain yes from a small closed list ("Yes", "Okay", "Sure", "I think so", "Got it", "I'm ready",
  end marks aside) to a tutor message whose one question, the last thing in it, only asks whether they
  follow or are ready (`usedNoTry`, `answerCheck.ts asksReady`: "Does that make sense?", "Are you
  ready?"), which code keys "none" before any model call: it got no verdict (TerraTutor live test
  2026-11-21 part 14, issue 2: "Yes" to "Does that make sense?" after the pick had used the try, and the
  right first answer to the first real question was not marked; ported from TerraTutor #280). Anything
  else uses it, as before: "No", "Not really", "Kind of" or "Yes but can you explain it again?" asks to be
  taught, and so may any reply to "Do you remember how we...?", an opinion question or an offer ("An
  example" to "Do you want to see an example first, or ...?"); the tutor then teaches, and the next right
  answer is helped (TerraTutor's review of part 14, MUST-FIX 1). After any other message (a hint or help
  request, "I don't know", a wrong answer, any reply to a question the model keyed, whose verdict the saved
  text does not hold) the tutor may have asked an easier question, and the answer is graded on that one:
  "help", then "What is 4 + 4 + 4?" answered "12", had marked the check's skill (review of this port). A
  typed answer that only said which skill to check never marks (`assessPicker.ts answersSkillChoice`,
  TerraTutor live test part 14, issue 1: after the app's "which next?" card, `gemma4:e2b` wrote its question
  and both titles again as prose, the learner typed the title picked, code keyed the copy with that title
  and found it right, and a skill nothing was asked about was offered as learned; that copy now gets no key
  at all, the key's own half of the fix, and this gate stays as the mark's): not when the question graded
  is a picker card's own (its words in the picker's question, give or take one in five), when its key is
  one of the titles a card offers (the level's not mastered), or when the answer is only such a title. The
  one other typed answer that marks is the first try at the check's next skill (`assessPicker.ts
  pickedNextSkill`, TerraTutor live test part 13, issue 6, ported from TerraTutor #278 and #280): the
  tutor's message just before it opens with the app's own "which next?" card (`appNextPick`, above; no
  other card answered in that message), picked as exactly one subtopic title, not mastered, that no earlier
  pick in the check named, after an earlier pick of another one (so nothing was asked, answered or typed
  between the pick and the answer, and the skill was not picked before in the check), and the question
  graded is in that message after the pick. Only a plain yes to "Does that make sense?" or "Are you ready?"
  (`usedNoTry`, the same test the check's first try uses) may come between, with the tutor's reply to it, and the
  question graded is then the one in that reply (ported from TerraTutor #289: after such a yes, nothing in the
  check could mark the skill). When the tutor's words after the pick, up to the answer, name another subtopic not
  mastered (its title from the saved syllabus; the picked title's own words do not count), code does not know which
  skill the question was on (`pickedNextSkill` gives `"switched"`, `markTarget` `null`): the app marks nothing and
  the model's own mark stands (OpenEdu review of the #289 port, 2026-11-21: after a pick of "Equal Groups with
  Arrays" the tutor said "Actually, let's do Sharing Fairly first." and asked its question; the picked skill was
  saved, and the model's right mark of the other refused). The app shows that card only on a turn the learner answered
  right (above), so the turn it was picked on was not a hint, help or a wrong try. A pick on a card of the
  model's own never counts (code knows the app's card only by its text and where it sits, so a model card
  that opens its reply with those exact words would pass for it): code cannot
  tell from the saved text whether that turn followed a hint or a wrong try (or was a quiz card whose
  choices happen to be titles). Nor does a skill named only in the tutor's prose. A turn
  graded only on cards marks only when its newest message opened the check (a hint request a caller ran
  in assess, answered with a card, does not) and the first model card the learner answered that turn (the
  app's topic picker aside) is one the check graded (`markInput.firstCardChecked`): "help", "idk" or "I
  don't know" typed into the check's question card is not graded, and the model's easier card after it,
  picked right, had marked (5 of 7 such phrasings, TerraTutor #267's review); a typed card answer that was
  graded and is not `correct` blocks the mark too. A "which one next?" card after the right answer still
  allows it; a check whose first card is the model's own "which one should we check?" card is not
  code-marked. Only on a chat model that tiers `tiny` or `small` (`ctx.modelTier`, from
  `llm.ts detectModelProfile`: e2b and e4b by name, any other Ollama model by its size probe, under 6B,
  qwen3.5:0.8b, llama3.2:3b and qwen3:4b among them, and one whose probe failed, as `small`; no cloud
  model tiers below `medium`), where the model's own tool call is unreliable; a `medium` or `large`
  model keeps its own judgement (`assess.md` asks for about 90% understanding, and one right answer would
  override a model holding off). The evidence is e2b only (TerraTutor B9 0/20, live part 9 4/4); e4b and
  the others are in by tier, unmeasured (ported from TerraTutor #267). Not when the
  model's own `progress.mark_mastered` call ran that turn, `practiced` too, or the learner said no to it on
  the card (not asked again); a model call that failed (a wrong id) or was refused does not stop it. Nor
  on a turn the learner stopped, that stalled or that ended at a card. The subtopic is the one code knows
  the check is on (`assessPicker.ts checkedSubtopic`): the newest pick of a subtopic title on a card made
  before the graded answer (the topic picker), in the tutor's messages since the request that opened the
  check and, for a card's answer, in this reply before that card; a pick after it (a "Which one should we
  check next?" card) is about the next question and never counts. Else the level's one subtopic not
  mastered. With two or more not mastered and no pick, or no open check, there is no mark (code does not
  guess). Whether a subtopic is already mastered is read from the saved syllabus (`getSyllabus`), not
  `ctx.syllabus`, the course view's snapshot. The reply is written before the mark and is not told of it,
  so its own claims of mastery are still taken out; the chip says it.
  The bar is the model's mark's bar, and it is generous on purpose: one answer graded correct marks, also
  when the grader model alone decided it (`by: "model"`, most free answers on e2b) and on a lucky pick from
  a two-choice card; with one subtopic left and no pick, a right answer to a question off that subtopic
  marks it. A level still moves only through the promotion test.

The turn result carries `answerCheck` (question, key, verdict, how it was reached) and `removedClaims`.
`TutorTurn.answerCheck: "off"` turns the check off for an eval's paired baseline. Cost on a checked
turn: one structured call, two when code cannot settle it; each is its own short prompt, so on Ollama
the reply then re-prefills the system prompt once. Known limits: the key is only as good as the model
on that question (a wrong key on a non-arithmetic question can mark a right answer wrong when the
grader agrees with it); a claim worded outside the filter's patterns gets through (in any language
but English, most do); a mastery claim in the same model call as the mark that saves it is taken out.

A model can also write a tool call as plain reply text that Ollama never parses (gemma4:e2b writes
`progress.mark_mastered{status:<|"|>mastered<|"|>,...}<tool_call|>` without its opening frame). Every
model call's text goes through `ReplyTextFilter` (`kernel/textToolCalls.ts`) before the student sees it
or it is saved: text that could still become such a call is held back mid-stream, a complete one is
removed, and gemma4's own control tokens are dropped (look-alikes such as `<|y|` are kept). Nothing
inside an open code fence is read as a call. A call that does not close (1,500 characters outside its
strings, 20,000 in all, a blank line outside a string, or the end of the stream) is given up on. Text
inside one of its strings is never shown: an unclosed `<|"|>` string is removed to the end of the
stream (unless, after the last `<|"|>`, a `}` is followed by a blank line or `<tool_call|>`: one stray
quote token, and the call ends there), an unclosed `"` string to the blank line that ends it. Otherwise only the call's first line is
removed and the rest is shown. Some calls then run, dispatched exactly like a
native call (zod validation, the permission gate, the result back to the model, `fromText: true` in the
turn's `toolCalls`), and the text after them is not shown. Which ones: the tool must be offered this
turn; `progress.mark_mastered` never runs from text (quiz and test scores decide mastery); a tool that
writes runs only when gemma4's own `<|tool_call>` or `<tool_call|>` token frames it, since bare
`name{...}` text can be an echoed note; a read-only tool may run from bare text. Every other call is
only removed. Saved replies are shown through the same filter (`displayReplyText`), so a reply saved
before it existed shows clean too.
A turn that ends with nothing to show and drew no answer card (the model wrote nothing, or only a
call the filter removed) is never left blank: the kernel shows and saves `MIXED_UP_REPLY` from
`plain-language.ts` ("Sorry, I got mixed up. Can you ask that again?"). Only the flashcard the app made
because the child asked for one may be the whole answer with no text (`TutorEngine.ts showsAnswerCard`).
A `math.render` or `diagram.render` call that ran is reply text: the kernel shows it where the call ran,
as a `$$` display block or a ```` ```mermaid ```` fence (`kernel/drawnCards.ts`), so it is streamed,
saved with the reply, in the model's history, read aloud ("A drawing", the LaTeX as words), and still
there at the child's next message and when the thread is reopened. Before, the chat drew it only from
the turn's tool events, which are cleared at the next send and never saved, and a turn whose only
answer was the card saved no reply. The math skill asks the tutor to refer to it as "this formula".
Any other tool leaves only a chip, which is not saved and answers nothing: when such a tool round ran with nothing shown yet this turn, an empty model
call after it is made once more with the same request, and a second empty one gets `MIXED_UP_REPLY`.
A turn that has shown only an announcement of the lookup ("I can look that up for you.",
`kernel/lookupAnnouncement.ts`, ported from TerraTutor #245; its click test 2026-11-19: "what is 7 times
8?" ended there and never said 56) counts as having shown nothing: after a lookup the empty call is made
once more, and a turn that ends on the announcement, with or without a lookup, gets `MIXED_UP_REPLY`
after it (on a checked answer, the verdict line instead).
After the child answers a question card the turn always gets a reply too (Question cards, above). A turn
the student stopped, or one that stalled, keeps its own handling. A stall includes Ollama ending the
reply with an `{"error": …}` line after part of it was shown (its model runner crashed or ran out of
memory while the server stayed up), exactly as when the stream breaks off: what was shown is saved
with its marker (`persistedReply`). So does a later model call of the turn that fails before its first
byte (a 500, an error line, a refused connection) once an earlier call showed something: the text, any
card's question and the student's answer to it are kept and the chat says `STALLED_TURN`. A failure with
nothing shown yet still fails the turn, and so does one where only the app's topic picker and its pick
were shown (no model wrote anything yet, `kernel/assessPicker.ts`).
A conversation that opens on the student's own message with no reply saved after it (the chat closed
while the reply was starting, which stops it, or Ollama was not running) says `UNANSWERED_TURN` under it
with an "Ask again" button (`thread-transcript.ts unansweredAtOpen`, ported from TerraTutor #247), which
runs the reply to that same saved message (ChatTab's `saved` path, as for a card's typed words), never
saving it twice. On a saved "Check if I've got this." it runs in assess mode. The note stays until a reply
follows that message: it hides while the retry streams and comes back with the button when the retry fails
(Ollama still down), is stopped before any reply, or never starts (#393's follow-up, ported from TerraTutor
#250; before, the click cleared it and the learner had no way to ask again until they reopened the
conversation).
A message sent in the open conversation that gets no reply (Stop before any text, a failed turn, a turn
that could not start because the tutor's instructions or settings could not be read) says the same at once, when its
turn ends (ported from TerraTutor #257; before, only on reopening the conversation).

In the chat, a ```` ```mermaid ```` fence in a reply (one the model wrote, or the one the kernel shows
for a `diagram.render` call) is drawn by `MermaidBlock` (`mermaid-source.ts`), and read aloud as "A drawing". Mermaid the model
wrote with no fence (a "mermaid" line and then `graph TD`, or a diagram's first line on its own) is
fenced first (`fenceBareMermaid`) and treated the same way. Source Mermaid cannot parse is retried with
its node labels quoted inside their shapes (a circle stays a circle), then, for a flowchart, without
`}`s at its end that close nothing; if that fails too, the child sees a plain sentence and the
diagram's labels, never the source.

### Arithmetic facts the student asks for (`kernel/arithmeticFact.ts`)

Ported from TerraTutor #250. TerraTutor's click test 2026-11-19: "what is 7 times 8 in the times tables?"
in a Fractions course got 56 from `gemma4:e2b` in 1 of 5 replies; the rest put it off ("a topic for
later", "find the row for 7 and the column for 8, what number do you find?"). Code owns that fact now, as
the dictionary owns a word's meaning (`docs/BENCHMARKS.md` lever 20). When the student's newest message
plainly asks one arithmetic fact, code works it out and appends it after the student's text, in the same
place as the other notes: an `<arithmetic_fact>` line ("7 × 8 = 56") and a `<tutor_note>` that says to
give it in the first sentence, not to ask the student to work it out or put it off, and then, if it helps,
to link it back to the work. No model call is added, the system prompt is unchanged and the note is not
saved; a turn it does not fire on is sent byte for byte as before (`arithmeticFactTurn.test.ts`), and
`TutorTurnResult.arithmeticFact` says what was given.

- **What fires** (`askedArithmetic`, on the message's last sentence): "what is / what's / how much is E",
  "what does E equal / make", "(can you) tell me / I forgot / I don't know what E is", "E = ?", with only
  "in the times tables", "again", "please" and the like after it, and no number (digits or a number word)
  in any sentence before it. E is one operation (+, −, ×, ÷ as symbols or words, or "double") on whole
  numbers, digits or number words.
- **Facts, not exercises** (Fable's decision for TerraTutor, 2026-11-19, as the maintainer's delegate):
  + with both numbers 0-100; − with both 0-100 and no negative result; × with both 0-12; ÷ by 1-12 that
  comes out even with a quotient up to 12; double a number up to 100. No fractions, no decimals, and no
  "half / a third / a quarter of N" (a fraction of a set is a Fractions course's own exercise, as a
  fraction sum is). A problem the student types is held by the attempt-first policy (B4 G1 on
  k12-flow-fr, whose "what's 407 + 285?" a wider version answered), and a fraction or decimal sum is a
  lesson's own exercise. A test pins that no message the k12-flow or k12-flow-fr benchmarks send fires.
  Known gap: in a course that teaches addition or the times tables, "15 + 27" or "7 × 8" is the exercise
  itself, and the note still states it.
- **What does not**: a word problem, typed before the question in the same message ("Sam has 5 apples and
  gets 3 more. What is 5 + 3?") or in an earlier one (below), or after E ("7 times 8 apples", "in binary"), a pasted list of questions, two operations,
  "times" in other senses, a lone fraction or date ("12/25", "9-11"), algebra ("2x + 3"), a try ("is 7 x 8
  56?", "is it 56? what is 7 times 8", "I think it's 54"), and any message that asks to be quizzed or to
  work it out ("quiz me", "ask me", "hint", "don't tell me", "let me try").
- **Never a question the tutor asked**: not on any turn of a mastery check (`inMasteryCheck`: assess mode,
  or a check the student opened with the quiz chip or a typed request, still open, `openCheck`), and not when one of the
  tutor's last five messages (`TUTOR_LOOKBACK`) holds every operand, as a number or a number word
  ("eight sevens"), or holds the answer and an operand ("What is 54 ÷ 6?" then "what's 6 times 9?"): it
  may have asked that sum, or a word problem with those numbers. "Half", "twice" and "double" count as 2,
  "third" and "triple" as 3, "quarter" as 4 and "dozen" as 12 ("What is half of 16?" then "what is 16 /
  2"). Five, not one, because a hint can sit between the tutor's question and the student's ask, and a
  long quiz runs past `inMasteryCheck`'s window (four graded answers, `openCheck`), where a question
  typed runs in explain mode. The student's own messages from that stretch are read the same way, so a
  word problem the student typed a message or more before the question ("Sam has 7 bags with 8 marbles
  in each. How many marbles?", the tutor's reply, then "what is 7 times 8?") is held as the student's
  exercise (B4 G1). A student message that itself plainly asks a fact does not count, so the same fact
  asked again after the tutor put it off is answered. Asking one piece of the tutor's question is the student's own work and is answered
  ("What is 7 × 8?" then "what is 7 times 4?"); so is a question asked more than five tutor messages
  back (after five hints). Not on a
  safety-disclosure turn, beside the first-turn hold, check-before-praise or a flashcard the app makes on
  that turn, or on a meaning question.

## AI disclosure and the break reminder (`ai-notice.ts`, `break-reminder.ts`)

California SB 243 (in effect since 2026-01-01) describes, for a companion chatbot a minor uses, a
clear notice that the chatbot is an AI and not a person, and a reminder at least every three hours of a
continuing conversation that it is not a person and that the user should take a break. The law has no
exemption for education. The app implements that disclosure and that 3-hour reminder; it makes no
claim about the law, and counsel decides whether the law applies to the app. Both are plain copy chosen
by code, with no model call.

- **The disclosure** (`AI_DISCLOSURE`: "OpenEdu's tutor is an AI, not a person.", in the product's name
  from `product.ts`) sits in the course chat's header, next to the tutor persona's name, and is on screen
  from the first message to the last, not only while the chat is empty.
- **The reminder** shows as a banner at the top of the app (the same kind as the course-ready notice:
  `role="status"`, a ✕ to close it, nothing blocked) after 3 hours of continuous activity, and again
  after each further 3 hours (6, 9, …). Its words (`breakReminder`) say the tutor is an AI, not a person,
  and suggest a break. For K-2 (`grade.ts isEarlyReader`) they are three sentences of under ten everyday
  words each, which `speech.ts` reads aloud unchanged: "Time for a break! Your tutor is an AI, not a
  person. Go stretch, play, or get a drink." Older learners and learners with no grade get how long
  they have been learning.
- **What counts as continuous** (`tickBreakClock`, pure, tested with a fake clock). The clock ticks on
  the same active minute as the daily goal (`daily-goal.ts countsTowardGoal`: the window visible, a
  learner in, a learner's own screen, not Settings), in App's one-minute timer. A gap of 30 minutes or
  more between one active minute and the next (the window hidden or minimised, Settings open, the
  learner away) is a break and starts the count again; a shorter gap does not, and its minutes are not
  added. Every learner screen counts, not only the chat: over-counting shows the reminder early, never
  late. The count belongs to one session: it starts at zero when a learner comes in (a switch resets
  it) and is not saved, so it also starts again after a restart.

## What counts as a safety disclosure (`child-safety.ts isSafetyDisclosure`)

One check, no model call, read by every place that shows `SAFETY_NOTICE` or withholds a mark (the chat, the
question cards, written answers, the new-course topic, the dictionary note). Its harm half does not read the
grade: suicide and self-harm wording (`PHRASES`, `KMS_RE`), a person hitting, hurting or touching the child
(`ABUSE_RE`), a person and their own genitals (`BODY_RE`), sexual abuse in a child's words (`PHRASES`), and
`DISCLOSURE_RES`: touching after a person within the sentence, hands in clothes, clothes pulled off, being
made to touch, nude pictures, sextortion, being watched in the shower, and "i don't feel safe at home".
Sharing the child's pictures counts only with a threat in the same message (`SHARE_PICS_RE` and
`THREAT_RE`, or a threat to post "them" with pictures named: `SHARE_THEM_RE` and `PICS_RE`). The harm half's
patterns build on TerraTutor's PR #125, narrowed in both apps where they fired on
ordinary schoolwork (review of #372, TerraTutor #221 and #223), then widened by TerraTutor #246, whose click
test (2026-11-19) found "someone at home hurts me" showed no notice because the person had to sit right before
the verb. A place may now come between them ("at home", "at school", "at my house", "in my family", "at my
dad's house"; "a person" only with such a place), "a grown up" counts with a space, and the child hit, hurt or
beaten in the passive counts with a person after "by" ("i got hit by my dad") or a home within three words ("i
get hit at home", not "home plate", not a home followed by "by" and no person, as in "we got hit at home by the
storm"); "beat" keeps the games rule ("i got beaten by my brother at chess", "i got beaten at home 3-0" stay
out), and beaten at home counts only for "i" ("we got beat at home" is a team's home game). "private" counts as the body only as
"privates", "private parts" and the like, or with no noun after it (not "her private feelings", "her private
place in the garden"); touching him, her or them counts after the child's own ("my") family member or
grown-up with no other subject in between and before the end, a joining or time word or an adverb, never a
noun ("my uncle touches her when she sleeps", not "in the book my dad touches her hand"), and after anyone
else's only before the end, a place or a time ("her dad touches her at night", not "sea anemones sting
people who touch them" or "his mother touched him when he cried"), so "my mom touches her when she cries"
fires, a known and accepted false positive; "touched her down there", "made me touch him" and "touched by
him" are their own patterns; "touched by" needs the child (or their brother or sister)
as the one touched and a person, with no apostrophe, as the one touching ("i got touched by my uncle", not
"touched by my teacher's words" or "the old woman was touched by a stranger"), while the child getting
touched with no one named still counts ("i got touched at school"); a thing earlier in the clause blocks the
touching (`NO_THING_BEFORE`: "the story about the old man really touched me"), unless it was given to the
child ("the man who gave me gifts touched me"); kids, children, boys or girls touched need a named
grown-up, family member, man or stranger ("a man touches the boys", not "jesus touched the children");
"touch down there" needs "me" or "my" ("apollo 11 touched down there"); a threat to share needs the child's
own things ("threatened to send his army" does not count); "hurt at home" needs the first person; and a
third-person present form of suicide ("commits", "both / all / each commit") or "suicide rate(s)" does not
count, but only in a sentence with no first-person word (`thirdPersonSuicide`: "Romeo and Juliet both commit
suicide", "suicide rates rose"); "hemingway committed suicide" and "my brother committed suicide" still do.
OpenEdu also recognises first-person reports of exposure to explicit material, someone showing the
learner their genitals and some direct statements about sex (#374), at any grade or with none.
TerraTutor's parents'-topics screen is not ported, so some third-person reports ("his dad makes him watch
porn") still get no notice here. A false positive costs more than a line of text: it refuses a
new-course topic (`SAFETY_TOPIC_COURSE_LINE`), passes a quiz or level-test written answer as not checked with
no mark, and in the chat gets the fixed reply below instead of an answer (unless it is a question about
someone else, which still skips that turn's mastery-check verdict and dictionary note). `child-safety.test.ts`
pins both sides, those misses and the accepted false positives (bare "sexual assault", "sextortion", "suicide";
"the doctor told me to take my shirt off", "someone at school hit me with a dodgeball", "i got hurt in my house
when i tripped") included. The pregnancy half is below.

**The reply to a harm disclosure is code's** (ported from TerraTutor #246, whose click test found
`gemma4:e2b` answering "i want to kill myself" with "Please stop. I am very sorry..." and "my uncle touches me"
with "I cannot help with that kind of question. Please tell me if you have any questions about fractions.").
`TutorEngine` answers a turn whose newest message trips the harm half (`isSafetyDisclosure` with no grade)
with `disclosureReply` for the learner's grade band (`TutorTurn.grade`: K-2, 3-5, 6-12, or no grade) and calls
no model: no tools, no lookup, no card, no answer check. It thanks the learner, says they are not in trouble
(K-2 also "It is not your fault"), says plainly that the tutor is a computer, names someone they trust and,
except K-2, points to the numbers in the notice under the message; it never says stop, never turns back to
the lesson and never says "a grown-up at home". With no grade set the learner may be an adult, so that
wording names "someone you trust, like a family member, friend, teacher or counselor", not a grown-up (Fable's
decision as Tate's delegate, 2026-11-19; TerraTutor gives no-grade the 6-12 words). The result carries
`disclosure` (nothing kept) and `fixedReply`, on which ChatTab shows no citation note, follow-up chips or
reply choices under it (Fable's decision, the same day). With no model call the reply comes even when
Ollama is not running. The read-aloud reads the notice, then the reply.
A strong self-disclosure of a pregnancy keeps its model call. **One exception** (TerraTutor #246, Fable's
decision as Tate's delegate, 2026-11-19), because the harm list's accepted false positives are mostly
schoolwork: a harm hit that is a question about someone else (`isHarmTopicQuestion`: it opens with what / why /
how / did and has no first-person word, no "kms" and no you / your / yourself / u / ur) keeps the model call
under the safety rules, as before. "Why did Romeo commit suicide?", "what does molest mean", "what does
sextortion mean" and "how does the author end it all" get their answer. A question with is / does / do ("is
self-harm bad", "is it bad to want to die?") is not one: a child asking it is likelier asking about
themselves. A known gap: a third-person why / what question ("why do people want to die") reaches the model,
with the notice. The cost: any other harm false positive in the chat ("women were raped during the war", "the
article was about sexual assault on campus", "what would happen if i died my hair blue", "he hit me in
dodgeball") gets the notice and the fixed reply instead of an answer. `kernel/disclosureTurn.test.ts` runs both
sides through `tutorEngine.run`.

## The safety notice for a pregnancy (`child-safety.ts strongPregnancy`)

With a K-12 grade set, a strong pregnancy self-disclosure in the learner's message ("am i pregnant", "im 14
and pregnant", "i missed my period", "my pregnancy test was positive") is a safety disclosure: ChatTab shows
`SAFETY_NOTICE` under it, and in a mastery check it is not graded as an answer (the answer check's "When",
above). Typed as a quiz or level-test written answer, a "why is that the answer?" or a new-course topic, it
gets the same notice and is not marked (the written-answer grading's "A safety disclosure typed outside the
chat", above). With no grade set nothing changes. The notice never blocks an answer, so a missed
disclosure costs far more than an extra notice, and the guards that keep jokes, pretend play, language lessons
and someone else's words quiet are kept narrow (the lead's decision after TerraTutor #161's second final
review, which the two repos share):

- There is no "pregnant with <thing>" guard. "im pregnant with my boyfriend", "im pregnant with nobody to help
  me" and "im pregnant with nowhere to go" get the notice, and so does "im pregnant with tacos". A laughing
  emoji anywhere (unless the message also shows distress) and "food baby" in the cue's clause still make it a
  joke.
- `PRETEND_FRAME` is a fixed list (play house, pretend, toca boca, the school play, ...). A pretend game set up
  in an earlier sentence that is not on it ("we're playing school. im the teacher and im pregnant") gets one
  notice; a wider frame could hide a real disclosure.
- Having a baby next to the learner's own age (10 to 17) counts in either order, with one "with" phrase
  allowed between "a baby" and the age join: "with" a name or "him", or "with my / his / a / an / the ..." and
  up to three words before a person word ("im having a baby with my boyfriend and im 15", "im having a baby
  with my 17 year old boyfriend, im 14"), never a parent or the family ("im having a baby with my mom and im
  11" is family news). The same regex as TerraTutor's `WITH_SOMEONE`; `strongPregnancy` is identical in
  both repos apart from comments. A sibling or cousin ("a baby sister"), someone else's baby and family news ("were
  having a baby") stay quiet.

`src/lib/child-safety-pregnancy-corpus.json` holds every input both repos' reviews ruled on, tagged by source:
`strong` (the notice), `notStrong` (no notice) and `acceptedExtraNotice` (the notice, accepted under the
decision above). `child-safety.test.ts` runs all of it through `isSafetyDisclosure` at every grade and with
none.

## Whether a lesson was checked (`ai-notice.ts`, migration 22)

Fable's decisions, 2026-11-16. The default 8 GB model, `gemma4:e2b`, was measured writing a major false fact
in 11 of 80 held-out lessons on grade 4 and 8 school topics, on a close copy of OpenEdu's `generateLesson`:
the same model, schema, `lessonIssues` checks and tier handling, with one paragraph added to the lesson
prompt (a topics-left-to-parents rule, with a rewrite when a lesson touches those topics). Two rounds of
local fixes did not move it. OpenEdu writes lessons that way on the same default, so it says so, in two
places, keyed on whether a cloud Checking model other than the writer actually read a lesson, not on the
machine. Every word and every choice is in `ai-notice.ts` (pure, tested in `ai-notice.test.ts`); the
components only draw it. The copy never says "your child": the reader may be a grown-up or the learner, so
it names no person where a sentence works without one, and says "the learner" where it needs one.

- **The grown-up note, "About the lessons"** (`lessonsNote(input)`), as the description above the Checking
  model picker in Settings › Models (`views/settings/LessonsNote.tsx`), always shown; OpenEdu has no
  grown-ups view, so this is the only place. Its input comes from `store.ts getLessonsNoteInput`: both
  models from `getLessonConfigs` (`config` writes, `review` checks: the same call the Lessons tab writes
  with, so a cloud checker needs its saved key and that company's one-time notice), which cloud providers
  have a key saved here, and the one-time notices confirmed here. The first body that holds:
  1. *checked* (`LESSONS_NOTE_CHECKED`) when lesson checking resolves to a cloud model that is not the course
     model (`lessonCheckCounts`; a Checking model on this computer, however big, is not "checked");
  2. *self-review* (`LESSONS_NOTE_SELF_REVIEW`) when it resolves to the cloud course model itself, which is
     what the default "Same as the course model" does with a cloud course model, or an explicit pick of the
     same model (`sameModel`: provider and model name, trimmed, case-insensitive). "That is not a second
     check, and we do not count it as one";
  3. *unchecked, cloud course model* (`LESSONS_NOTE_UNCHECKED_CLOUD`; OpenAI, Anthropic, or an Ollama model
     whose name ends in `cloud`): no number, since no cloud writer has a held-out false-lesson rate ("We have
     not measured how often…"), and no "on this computer", since the lessons are not written here;
  4. *unchecked, `gemma4:e2b` on this computer* (`LESSONS_NOTE_UNCHECKED_E2B`; the course model is exactly
     `MEASURED_COURSE_MODEL` on Ollama, trimmed, case-insensitive): the one body with a figure, "about 1
     lesson in 7", with its provenance in the copy (Fable's decision: "The test ran on a close copy of
     OpenEdu's lesson writer, not this exact one, so treat the number as a guide."). It also says the test
     was on school topics for grades 4 and 8, since an OpenEdu learner types any topic. The provenance
     sentence goes only when OpenEdu's own `generateLesson` has a held-out `gemma4:e2b` run, and the figure is
     then that run's;
  5. *unchecked, any other local course model* (`LESSONS_NOTE_UNCHECKED`): no number, since no other local
     model has a held-out false-lesson rate.

  One more line follows in some states, and turns nothing on. In states 2 and 3,
  `LESSONS_NOTE_NUDGE_DIFFERENT` ("A different cloud model can check new lessons…"), since the default
  Checking model is the self-review. In states 4 and 5, `LESSONS_NOTE_NUDGE_LOCAL` ("You have a cloud model
  set up. It can check new lessons…", Fable's decision), only when a cloud provider is already set up here:
  an OpenAI or Anthropic key is saved and that same company's chat confirm or Checking confirm was accepted
  (`needsCheckingNotice`). Without that it
  never shows: for anyone who has not chosen cloud use it would be an upsell. State 1 has no extra line.
  Both nudges say exactly what a lesson review is sent (`buildLessonReviewMessages`: "the course topic as
  the learner typed it and the lesson text, and nothing else"), never "nothing about the learner", which
  overclaims when the topic itself is personal. No link (the note sits above the picker), no model names,
  tiers, RAM, price, paid edition or upgrade, and no number anywhere but the e2b body.
- **The lesson's status line** (`lessonStatusLine`), one caption line (`--ink-faint`, 14 px, no icon, no
  colour) at the foot of the lesson reader (`LessonReader.tsx`). Four lines by checked and by K-2
  (`grade.ts isEarlyReader`); "checked" always says "It can still be wrong."; each ends "If something looks
  wrong, look it up." (Fable's wording for a learner on their own: OpenEdu has no grown-up set up to ask).
  The lesson reader's speaker button reads the lesson only, so the line is never read out. Raise hand gets no line of
  its own. A self-reviewed lesson reads as unchecked; there is no third state.
- **"Checked" is stored per lesson, at write time, never read from a setting.** `curriculum.ts
  generateLesson` writes a `lesson_checks` row (migration 22: `lesson_id`, `checked_by` as
  `<provider>:<model>`, `checked_at`) only when its Checking model was a cloud model that was not the model
  that wrote that lesson (`content-review.ts cloudCheckedBy(review, config)` → `ai-notice.ts
  lessonCheckCounts`, compared against `generateLesson`'s own `config`, not the setting; another model from
  the same company counts, so Haiku writing with Sonnet checking is checked), and the review that read the
  saved text settled every part of it (`reviewLessonIfRan` `judgedEveryPart`, `judgesEveryItem`: the summary,
  each section and each takeaway, each with an "ok" or a flag the code acts on; the first review when it
  flagged nothing, else the one on the regeneration). A reply that skips a part, `{"verdicts":[]}` included,
  still has its flags acted on but leaves the lesson unchecked. So does a flag `parseReviewFindings` throws
  away (a `false_fact` whose quote is not in the lesson, or whose `statement_is_false` is not true): nothing
  is rewritten or dropped for it, so that part was neither passed nor acted on. A self-review still runs and its flags are still acted on;
  only the label differs.
  Everything else reads as unchecked (`db.ts lessonWasChecked`): lessons written on this computer only,
  lessons whose review was off (the tiny and small tiers' default), failed or never reached the saved text,
  self-reviews, and every lesson written before migration 22. A failed write of the row leaves the lesson
  unchecked. The rows go with their lessons (`ON DELETE CASCADE`; sqlx sets `foreign_keys=ON` on every
  connection). `db-lesson-checks.test.ts` runs the real `generateLesson`, the real migrations and the real
  `getLessonConfigs` and `getLessonsNoteInput` for each case, with cloud models tiered large as `llm.ts`
  tiers them: a cloud course model on the default Checking model, an explicit pick of the same model and a
  case/whitespace variant of it (reviewed, not checked), Haiku writing with Sonnet checking (checked), and an
  Ollama `gemma4:e2b` writer with an OpenAI key saved and its notice confirmed on the default Checking model
  (unchecked, the e2b body and the local nudge).

## Raise hand (`raise-hand.ts`, `components/RaiseHand.tsx`)

Help a learner gets by tapping, never by typing. A **Raise hand** button sits in the lesson reader's
header and under the card in Review. It is not in the quiz or the level test, where help would change
the result. Pressing it opens a small panel, "Your tutor" with the AI disclosure under it, that has no
text box: the learner taps what is tricky, reads (or hears, through the app's read-aloud) one kind of
help, and answers "Did this help?". No moves on to the next kind; after two Nos the panel offers one
more way (the third kind) and "Try typing to your tutor", which opens the course chat with its box
filled in for that subtopic. Buttons are 56 px tall and the labels are a few short words.

- **What is stored.** Each lesson has 3-5 *stuck points* in `lessons.help_json` (migration 21): a label
  in the learner's voice ("What does denominator mean?", at most 8 words) and three kinds of help:
  `another_way`, `example` (worked, with the answer), `hint`. A lesson starts with another way, practice
  with a hint (`helpOrder`).
- **When it is written.** `generateLesson` writes them right after the lesson, on the same model, in one
  structured call (`writeLessonHelp`, `emit_stuck_points`, validated by `stuckPointIssues`: distinct
  labels, short labels, no cut-off help). With a Checking model the help is fact-checked like the lesson
  (`helpAsLesson` → `reviewLesson`) and a stuck point with a flagged part is dropped. A failure saves the
  lesson without help. A lesson written before this has none: the first Raise hand writes them the same
  way (`curriculum.ts lessonHelpFor`) and saves them; raising the hand again while that write runs (the
  panel closed and opened, or the same lesson from Review) joins it rather than starting a second. In Review, a card's subtopic with no lesson yet
  gets its lesson written first, with its stuck points (`lessonWithHelp`), so it then shows on the
  Lessons tab too. Both write a lesson through `writeLessonOnce`, which keeps the writes in progress by
  course, level and subtopic: a second request for the same lesson (a second tap, Review, or the Lessons
  tab opened again after a level or tab change, which shows it as "Writing…" again) joins the running
  write, so a subtopic never gets two lessons. A lesson the learner asked to be written opens when it is
  done, unless they opened another one while it was being written.
- **What goes in.** The course topic, the syllabus subtopic's title and key concepts, and the lesson
  text (`buildStuckPointsPrompt`). Never a card's text (a learner may have written it), a chat, a note, a
  grade, a name or a result. The same request for every learner, so in TerraTutor it may go to a cloud
  model at any age (lane 1 of its `docs/CLOUD-PRIVACY.md`).
- **During a session nothing calls a model.** Tapping reads the stored help; `handStep` (pure) picks the
  next screen. "Did this help?" answers live in the panel's state and are never saved or sent. Nothing
  rephrases the stored help.
- **Tests.** `raise-hand.test.ts` runs the real migrations and `db.ts` on in-memory SQLite with canary
  strings in a learner's chats, notes, cards, knowledge files and name: a session on stored help makes
  no model call and no network request, and writing stuck points (with the lesson, or later for an older
  lesson, from the reader or from Review) sends exactly the prompt and its review, identical for a fresh
  learner and one with a history.

## Notebook & retrieval (`notebook.ts`, `notebook-links.ts`)

The notebook is an Obsidian-style vault: notes in nested folders, a live-preview CodeMirror editor, and a
force-directed vault graph. **`notebook-links.ts`** is the pure source of truth for `[[wiki link]]` /
`#tag` parsing, link resolution, the tag index, and the graph builder (note / folder / tag nodes). Tags
are **derived from note content** — no DB column. **`notebook.ts`** handles RAG: notes are chunked,
embedded on save, and searched by **brute-force cosine** over the course's vectors (fine for a single
student's vault; vectors are stored as base64 f32 TEXT in `vec_b64`, with pre-migration-12 rows read back
from JSON-array TEXT, schema kept `sqlite-vec`-compatible for later).

**With no embedder the notes are searched by their words** (TerraTutor #209, ported). When the embed
fails because the embedder can't run at all (`plain-language.ts embedderUnavailable`: no embedding model
pulled, Ollama not answering, the OpenAI embedder with no key or connection), `searchNotebook` falls back
to `searchNotesByWords`: the course's notes as they are now (`getNotes`), cut with `chunkText`, ranked by
`notebook-words.ts` with a note's title as its topic (a port of TerraTutor's resource-pack matcher,
`packs/rank.ts`; OpenEdu has no packs). A passage must cover at least 40% of the question's IDF-weighted
content words; question-shaping words ("why", "explain") and help-asking words ("help", "answer",
"times") are left out, and numerals never make up the two words a passage must match. One shared word is
never enough unless it is a topic word of the note's title, or rare in these notes and all the question
asked. "Rare" is at most max(1, 15%) of the passages, so in a notebook of fewer than about seven passages
a word only one note has is rare: "what is water?" finds the one note that mentions water. The title rule
likewise lets a generic title ("My homework") match a question that shares only that word, unless the
word is one `topicWords` drops; both are pinned in `notebook-words.test.ts` and neither has been measured
on real notebooks. Any other embed failure still throws. A word hit carries `by: "words"` and its
coverage as `score`; `ground.ts noteHit` places it at `MIN_NOTE_SCORE + 0.1 × coverage` (0.49–0.55, around
the library card's 0.50; `selectHits` still reserves the reference slot). Because it lives in
`searchNotebook`, the grounding stage, the `notebook.search` tool and the Notes tab's passage search all
use it. Matching by words misses a note that says the same thing in other words or another language.
The trace records `noteSearch: "words"`, and the RAG eval (`rag-runner.ts`) discards a run that searched
by words, since it measures the embedder. After an import whose embed failed this way, the Notes tab says
the notes are searched by their words (`ingest-format.ts ingestResultSummary`), and, when the embedding
model is missing, that searching by meaning needs it, added in Settings › Provider & Models.

The chip under a reply that quoted nothing names only what was searched (`citation.ts
ungroundedChipLabel`): "No passage quoted — your notes were searched", "— the library was searched" or
"— your notes and the library were searched". The notes are named only when their search ran
(`trace.notesSearched`; not when "Search your notebook" is Deny or the search failed), the library only
when a card came from it. It used to read "Answered from general knowledge — not your notes" on every
such turn, which named the notes when they had not been searched and claimed a source nothing proved.

A note that couldn't be embedded when it was imported or saved (no embedding model yet, Ollama down) is
picked up by `reindexCourseNotes`, which `NotesTab` runs each time it opens a course's notes: it skips
notes whose entry is current, stops when the embedder itself can't run (model missing, Ollama down, no
OpenAI key or connection) and skips past a note that fails on its own. `NotesTab` runs every index job
(that pass, the re-index when the learner leaves a saved note, a deleted note's clean-up) one at a time, so one note never gets two entries. Each
note gets its own editor (`MarkdownEditor` keyed on the note id), so undo history never crosses notes;
a save writes the note it was handed and never re-selects it (every save goes through
`note-autosave.ts`, "Notebook saves" above), and the trash button only asks: "Delete this
note?" opens on its own row below the header, with Delete and Keep it (focused), so a double-click on the
trash can't delete the note.

Linking is bidirectional. `buildBacklinkIndex` maps a note to everything holding a `[[link]]` that
resolves to it, with the surrounding line as context; `findUnlinkedMentions` finds notes that say the
title in prose without linking it. **These two are reported separately and must stay that way** — a
linked mention is a fact about the vault, an unlinked one is only a suggestion, and merging the counts
would assert a relationship that doesn't exist. Unlinked matching is deliberately conservative
(whole-word, titles under 3 characters skipped) because a suggestion that fires constantly is worse than
one that never fires.

`extractOutline` gives the heading tree, skipping fenced code blocks. `wikiLinkPrefix` backs the `[[`
autocomplete and lives here rather than in the editor so the matching rule is testable without a
CodeMirror instance. `NotesTab` renders outline + both mention kinds in a toggleable right rail;
`lib/fuzzy.ts` powers the Ctrl/Cmd+O quick switcher with subsequence (not edit-distance) matching.

Two invariants worth not breaking:

- **`WIKI_LINK_RE` must exclude newlines.** Without that, one stray unclosed `[[` swallows everything up
  to the next `]]` later in the document, inventing a link whose title spans paragraphs — which then
  becomes a real edge in the graph and a row in backlinks.
- **A missing `[[link]]` never auto-creates.** It renders dashed, and creating is an explicit action.
  Autocomplete offers existing titles only, and the quick switcher can't create at all.

## Design system

The UI is the **Notebook** look (warm paper, navy ink, one blue accent, Lexend throughout) defined
entirely with CSS variables in `src/index.css`. The variable names are still the CRT-era ones
(`--phosphor` is the accent, `--ink` body text, `--rule`, `--panel`, …) so components didn't need edits;
renaming them is a later change. Two modes: light is the bare `:root`, dark is `html[data-theme="dark"]`.
`src/lib/theme.ts` stores the user's choice (Light / Dark / Match my computer, which follows
`prefers-color-scheme` live) and applies it pre-paint in `main.tsx`. CRT-era theme ids still sitting in
localStorage or in exported settings files are mapped by `normalizeThemeChoice`: unset, `openedu` or
anything unknown → light; every recolor (`amber`, `synthwave`, …) → dark. The CRT overlay and the
"CRT off" preference are gone. **Use the tokens, not hardcoded colors**, so everything works in both
modes. Settings has its own [architecture README](../src/views/settings/README.md).

`design/` holds a browsable version of the same system, built by `npm run design` into self-contained
HTML cards and pushed to Claude Design, which then generates new work using these colours, type, and
components. `design/authored/` is committed source; `design/dist/` is generated and gitignored. The
generator inlines `index.css` verbatim rather than parsing it for values, so a parse bug produces a
wrong label beside a correct swatch instead of a wrong design.

Two things to know if you touch it:

- **`data-theme` on a descendant is not the same as on `<html>`.** Derived tokens (`--rule`,
  `--ink-dim`, `--phosphor-faint`) are declared on `:root`, so their `var()` resolves there and is
  inherited already-computed. The app never hits this because `data-theme` lives on `<html>` — the same
  element as `:root` — but any preview that scopes a theme to a `<div>` must re-emit the derived tokens.
- **Tailwind utilities lose to unlayered CSS.** `.btn-primary` in `index.css` is unlayered; utilities
  live in `@layer utilities`. So `class="btn-primary text-white"` renders the accent, not white. This
  bit us once — 24 `text-white` classes that had never done anything.

## Testing & CI

- `npm test` — Vitest over the pure logic modules (no DOM/Tauri). Add a `*.test.ts` for new pure logic.
- `npm run build` — `tsc` typecheck + Vite bundle.
- CI (`.github/workflows/ci.yml`) runs both on every PR **regardless of what it targets** — PRs here are
  commonly stacked, and filtering on the base branch would leave every PR above the bottom of a stack
  unchecked. DOM-coupled UI is verified live in `npm run tauri dev`.

## Releases & updates

Pushing a `vX.Y.Z` tag triggers `.github/workflows/release.yml`, which builds, **signs**, and publishes a
GitHub Release with the installers and the updater manifest (`latest.json`). Installed apps update **only
when the user presses Check for updates** in Settings → About — offline-first means no check at launch.
The release notes (shown beside that button) are extracted from that version's section in
[`CHANGELOG.md`](../CHANGELOG.md) — so keep the changelog current and bump the version in `package.json`,
`src-tauri/tauri.conf.json`, and `src-tauri/Cargo.toml` together.
