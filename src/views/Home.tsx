import { useEffect, useState } from "react";
import type { Course, Syllabus } from "../types";
import { getSyllabus, getQuizAttempts } from "../lib/db";
import { pendingLevelTest } from "../lib/level-test-checks";
import { getLevelMeaning } from "../lib/curriculum";
import { rankNextSteps, continueStep, type NextStep, type NextStepAction } from "../lib/next-step";
import {
  DAILY_GOAL_OPTIONS, courseProgressPct, goalProgress, goalSentence,
} from "../lib/daily-goal";
import { describeGenerationState } from "../lib/plain-language";
import { APP_NAME } from "../lib/product";
import { IconArrowRight } from "../components/icons";
import AskPanel from "../components/AskPanel";
import { CompanionSprite } from "../components/CompanionSprite";
import { routeFor } from "../lib/ask/route";
import { buddyFor, buddyLine, buddyName } from "../lib/companion/buddy";
import { isSafetyDisclosure } from "../lib/child-safety";
import SafetyNotice from "../components/SafetyNotice";
import type { Grade } from "../lib/grade";

// The learner's Home — the first screen after picking a learner, and the answer to "what do I do
// now?". One primary action (Continue: the most recent course and its next step, ranked by the same
// rules as the Next step card inside a course), a daily goal with today's progress, and the courses
// as cards. Starting something new is secondary. Everything shown is data the app already writes;
// the daily goal and today's minutes live in the plugin store, per learner (store.ts).

interface HomeProps {
  learnerName: string;
  courses: Course[];
  /** Chosen minutes per day, or null until the learner picks one. */
  dailyGoal: number | null;
  onChooseGoal: (minutes: number) => void;
  /** Minutes this learner has spent in the app today (App counts them). */
  minutesToday: number;
  onContinue: (courseId: string, action?: NextStepAction) => void;
  onOpenCourse: (courseId: string) => void;
  onResumeCourse: (courseId: string) => void;
  /** Opens the new-course flow; with a topic, the topic box starts filled in (from Ask). */
  onStartNew: (topic?: string) => void;
  grade: Grade | null;
}

interface CourseGlance {
  syllabus: Syllabus | null;
  mastered: number;
  total: number;
}

function needsBuilding(course: Course): boolean {
  return course.generation_state != null && course.generation_state !== "completed";
}

function greeting(now: Date): string {
  const h = now.getHours();
  if (h < 12) return "Good morning";
  if (h < 17) return "Good afternoon";
  return "Good evening";
}

export default function Home({
  learnerName, courses, dailyGoal, onChooseGoal, minutesToday, onContinue, onOpenCourse, onResumeCourse, onStartNew, grade,
}: HomeProps) {
  const recent = courses[0] ?? null; // getCourses orders by updated_at DESC
  const [glances, setGlances] = useState<Record<string, CourseGlance>>({});
  const [nextStep, setNextStep] = useState<NextStep | null>(null);
  const [changingGoal, setChangingGoal] = useState(false);
  // Ask: what's typed in the box, and the question being answered (null = no answer open).
  const [draft, setDraft] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  const buddy = buddyFor(recent);
  const route = routeFor(draft);
  const ask = (q: string) => { const t = q.trim(); if (t) { setAsked(t); setDraft(""); } };
  const toCourse = (topic: string) => { const t = topic.trim(); setDraft(""); onStartNew(t || undefined); };
  // A disclosure typed in the box gets the notice right away (AskPanel answers it with fixed words).
  const draftIsDisclosure = draft.trim().length > 0 && isSafetyDisclosure(draft, grade);

  // One syllabus read per course (for the card's progress) and the attempts of the most recent one
  // (for Continue). Re-run when the list changes — a finished build or a level-up lands here.
  useEffect(() => {
    let alive = true;
    (async () => {
      const entries = await Promise.all(courses.map(async (c) => {
        const syllabus = await getSyllabus(c.id, c.current_level).catch(() => null);
        const total = syllabus?.subtopics.length ?? 0;
        const mastered = syllabus?.subtopics.filter((s) => s.mastered).length ?? 0;
        return [c.id, { syllabus, mastered, total }] as const;
      }));
      if (!alive) return;
      const map = Object.fromEntries(entries);
      setGlances(map);
      if (recent && !needsBuilding(recent)) {
        const attempts = await getQuizAttempts(recent.id).catch(() => []);
        const testWaitingForMarks = (await pendingLevelTest(recent.id, recent.current_level).catch(() => null)) !== null;
        if (!alive) return;
        const steps = rankNextSteps({
          course: recent, level: recent.current_level, currentSyllabus: map[recent.id]?.syllabus ?? null,
          attempts, canRegenerate: false, canPromote: recent.status === "active", testWaitingForMarks,
        });
        setNextStep(continueStep(steps));
      } else {
        setNextStep(null);
      }
    })();
    return () => { alive = false; };
  }, [courses, recent]);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-8 bg-bg">
      <div className="max-w-3xl mx-auto space-y-6">
        <header>
          <h1 className="text-3xl font-semibold text-ink" style={{ fontFamily: "var(--font-display)" }}>
            {greeting(new Date())}, {learnerName}.
          </h1>
          <div className="flex items-center gap-3 mt-3">
            <CompanionSprite spriteId={buddy.id} size={40} mood="idle" />
            <p className="text-base text-[var(--ink-dim)]">
              <span className="text-ink font-medium">{buddyName(buddy)}:</span>{" "}
              {buddyLine({ learnerName, hour: new Date().getHours(), recent, minutesToday, dailyGoal })}
            </p>
          </div>
        </header>

        {/* Ask anything — a one-off question gets a short interactive explainer, a subject gets a course. */}
        <form
          className="rounded-2xl border border-[var(--rule)] bg-panel p-4 flex flex-col gap-3"
          onSubmit={(ev) => { ev.preventDefault(); if (route === "ask") ask(draft); else toCourse(draft); }}
        >
          <label htmlFor="ask-box" className="text-sm text-phosphor-ink font-semibold">Ask {buddyName(buddy)} anything, or name something to learn</label>
          <input
            id="ask-box"
            className="cf-input text-lg"
            value={draft}
            onChange={(ev) => setDraft(ev.target.value)}
            placeholder="How does a vaccine work?  ·  Spanish for travel"
            autoComplete="off"
          />
          {draftIsDisclosure && <SafetyNotice large={grade !== null && grade <= 2} />}
          {draft.trim() && (
            <div className="flex flex-wrap gap-2">
              <button type={route === "ask" ? "submit" : "button"} onClick={route === "ask" ? undefined : () => ask(draft)}
                className={`btn ${route === "ask" ? "btn-primary" : ""}`}>Answer it now</button>
              <button type={route === "course" ? "submit" : "button"} onClick={route === "course" ? undefined : () => toCourse(draft)}
                className={`btn ${route === "course" ? "btn-primary" : ""}`}>Build a full course</button>
            </div>
          )}
        </form>

        {asked && (
          <AskPanel
            key={asked}
            question={asked}
            grade={grade}
            buddy={buddy}
            onAsk={ask}
            onMakeCourse={toCourse}
            onClose={() => setAsked(null)}
          />
        )}

        {/* Continue — the one thing to do now */}
        {recent ? (
          <section className="rounded-2xl border border-phosphor/40 bg-panel p-6" style={{ boxShadow: "var(--shadow-soft)" }}>
            <div className="text-sm text-phosphor-ink font-semibold mb-1">Continue</div>
            <h2 className="text-2xl text-ink font-semibold leading-tight" style={{ fontFamily: "var(--font-display)" }}>
              {recent.title}
            </h2>
            <p className="text-base text-[var(--ink-dim)] mt-1">
              Level {recent.current_level} — {getLevelMeaning(recent.current_level)}
            </p>
            {needsBuilding(recent) ? (
              <>
                <p className="text-base text-ink mt-4">{describeGenerationState(recent.generation_state)}</p>
                <button onClick={() => onResumeCourse(recent.id)} className="btn btn-primary mt-4" style={{ fontSize: "1.05rem", padding: "12px 22px" }}>
                  Finish building it
                </button>
              </>
            ) : (
              <>
                {nextStep && (
                  <div className="mt-4 rounded-xl bg-panel-lite/50 border border-[var(--rule)] p-4">
                    <div className="text-base text-ink font-medium">{nextStep.title}</div>
                    <div className="text-sm text-[var(--ink-faint)] mt-0.5">{nextStep.blurb}</div>
                  </div>
                )}
                <button
                  onClick={() => onContinue(recent.id, nextStep?.action)}
                  className="btn btn-primary mt-4"
                  style={{ fontSize: "1.05rem", padding: "12px 22px" }}
                >
                  Continue
                  <IconArrowRight size={16} />
                </button>
              </>
            )}
          </section>
        ) : (
          <section className="rounded-2xl border border-phosphor/40 bg-panel p-6" style={{ boxShadow: "var(--shadow-soft)" }}>
            <h2 className="text-2xl text-ink font-semibold leading-tight" style={{ fontFamily: "var(--font-display)" }}>
              Let's pick something to learn.
            </h2>
            <p className="text-base text-[var(--ink-dim)] mt-1">
              Tell {APP_NAME} a topic and it writes you a course, from the basics up. It takes a few minutes.
            </p>
            <button onClick={() => onStartNew()} className="btn btn-primary mt-4" style={{ fontSize: "1.05rem", padding: "12px 22px" }}>
              Start a course
            </button>
          </section>
        )}

        {/* Daily goal */}
        <section className="rounded-xl border border-[var(--rule)] bg-panel p-5">
          <div className="flex items-center gap-2 mb-3">
            <span className="glow-line" />
            <h3 className="text-sm text-phosphor-ink font-semibold">Today</h3>
          </div>
          {dailyGoal === null || changingGoal ? (
            <div>
              <p className="text-base text-ink mb-3">How many minutes a day do you want to learn?</p>
              <div className="flex flex-wrap gap-2" role="group" aria-label="Minutes per day">
                {DAILY_GOAL_OPTIONS.map((m) => (
                  <button
                    key={m}
                    onClick={() => { onChooseGoal(m); setChangingGoal(false); }}
                    className={`btn ${m === dailyGoal ? "btn-primary" : ""}`}
                  >
                    {m} minutes
                  </button>
                ))}
              </div>
              <p className="text-sm text-[var(--ink-faint)] mt-3">You can change this any time.</p>
            </div>
          ) : (
            <GoalBar minutes={minutesToday} goal={dailyGoal} onChange={() => setChangingGoal(true)} />
          )}
        </section>

        {/* Courses */}
        {courses.length > 0 && (
          <section>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm text-[var(--ink-dim)] font-semibold">Your courses</h3>
              <button onClick={() => onStartNew()} className="text-sm text-phosphor-ink hover:text-phosphor-bright transition-colors">
                + Start a new course
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {courses.map((course) => {
                const g = glances[course.id];
                const pct = courseProgressPct(course, g?.mastered ?? 0, g?.total ?? 0);
                const building = needsBuilding(course);
                return (
                  <button
                    key={course.id}
                    onClick={() => (building ? onResumeCourse(course.id) : onOpenCourse(course.id))}
                    className="rounded-xl border border-[var(--rule)] bg-panel hover:border-phosphor text-left transition-colors group p-4"
                  >
                    <div className="flex items-start justify-between gap-3 mb-3">
                      <span
                        className="text-ink group-hover:text-phosphor-bright leading-tight line-clamp-2 transition-colors"
                        style={{ fontFamily: "var(--font-display)", fontSize: "1.15rem", fontWeight: 500 }}
                      >
                        {course.title}
                      </span>
                      <span className="text-sm text-[var(--ink-dim)] shrink-0 mt-0.5">
                        {course.status === "completed" ? "Done" : `Level ${course.current_level}`}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-lcd overflow-hidden" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${course.title}: ${pct}% done`}>
                      <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, background: "var(--phosphor)" }} />
                    </div>
                    <div className="text-sm text-[var(--ink-faint)] mt-1.5">
                      {building
                        ? <span className="text-warning">Not finished — click to continue building</span>
                        : g && g.total > 0
                          ? `${g.mastered} of ${g.total} topics learned at this level · ${pct}% of the course`
                          : `${pct}% of the course`}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

function GoalBar({ minutes, goal, onChange }: { minutes: number; goal: number; onChange: () => void }) {
  const p = goalProgress(minutes, goal);
  return (
    <div>
      <p className={`text-base ${p.done ? "text-phosphor-bright" : "text-ink"}`}>{goalSentence(minutes, goal)}</p>
      <div className="h-2 rounded-full bg-lcd overflow-hidden mt-3" role="progressbar" aria-valuenow={p.pct} aria-valuemin={0} aria-valuemax={100} aria-label="Today's goal">
        <div className="h-full rounded-full transition-all" style={{ width: `${p.pct}%`, background: "var(--phosphor)" }} />
      </div>
      <p className="text-sm text-[var(--ink-faint)] mt-2">
        Your goal is {goal} minutes a day.{" "}
        <button onClick={onChange} className="text-phosphor-ink hover:text-phosphor-bright transition-colors">Change</button>
      </p>
    </div>
  );
}
