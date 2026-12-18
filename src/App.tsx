import { useState, useEffect, useCallback, useRef } from "react";
import type { Course, View, LLMProvider, QuizViewContext } from "./types";
import {
  getCourses, deleteCourse, checkDatabaseHealth, listLearners, setActiveLearnerId, getActiveLearnerId, touchLearner,
  setLearnerGrade, renameLearner, getLegacyUsageMode,
} from "./lib/db";
import { autoPickLearner, needsPicker, type LearnerRow } from "./lib/learners";
import { normalizeGrade } from "./lib/grade";
import { errorText, isMigrationError, type DbHealth } from "./lib/db-resilience";
import {
  getLLMProvider, getTourSeen, setTourSeen, getDailyGoal, setDailyGoal, getActiveMinutes, setActiveMinutes,
} from "./lib/store";
import { minutesToday, tickActiveMinutes, countsTowardGoal, type ActiveMinutes } from "./lib/daily-goal";
import { tickBreakClock, NEW_BREAK_CLOCK } from "./lib/break-reminder";
import { breakReminder } from "./lib/ai-notice";
import type { NextStepAction } from "./lib/next-step";
import { opensWhenBuilt, readyNotice, readyNoticeAfter } from "./lib/course-ready";
import { probeEnvironment, showsSetupGate, tourMayShow, warmTutorInBackground, type SetupStatus } from "./lib/setup-check";
import { log, unloadOllamaModels } from "./lib/llm";
import { savePendingEdits } from "./lib/note-autosave";
import { getCurrentWindow } from "@tauri-apps/api/window";
import SetupGate from "./components/SetupGate";
import DataDamagedBanner from "./components/DataDamagedBanner";
import TutorWarmingBanner from "./components/TutorWarmingBanner";
import TourOverlay, { TOUR_STEPS } from "./components/TourOverlay";
import BootSequence from "./components/BootSequence";
import Titlebar from "./components/Titlebar";
import LearnerPicker from "./components/LearnerPicker";
import LearnerMenu from "./components/LearnerMenu";
import StartupFailed from "./components/StartupFailed";
import OutsideLinkNote from "./components/OutsideLinkNote";
import Sidebar from "./components/Sidebar";
import Home from "./views/Home";
import Dashboard from "./views/Dashboard";
import CourseView from "./views/CourseView";
import Settings from "./views/settings/Settings";
import QuizFullScreen from "./views/QuizFullScreen";
import PromotionTestFullScreen from "./views/PromotionTestFullScreen";

// Disable browser/OS default context menu app-wide
if (typeof document !== "undefined") {
  document.addEventListener("contextmenu", (e) => e.preventDefault(), { capture: true });
}

export default function App() {
  const [booted, setBooted] = useState(false);
  const [currentView, setCurrentView] = useState<View>("dashboard");
  // Where the learner is now, for a course build that finishes in the background: its callback was made
  // when the build started, so its own `currentView` is stale.
  const viewRef = useRef(currentView);
  viewRef.current = currentView;
  // A course that finished building while the learner was elsewhere (course-ready.ts): a notice with
  // an Open button, until they open or dismiss it.
  const [readyCourse, setReadyCourse] = useState<{ id: string; title?: string } | null>(null);
  const [selectedCourseId, setSelectedCourseId] = useState<string | null>(null);
  // Where the course view lands when opened from Home's Continue button (next-step.ts). Consumed by
  // CourseView's initial state; cleared on every other way into a course.
  const [courseInitialAction, setCourseInitialAction] = useState<NextStepAction | undefined>(undefined);
  // Learner Home: the daily goal (null = not chosen yet) and today's active minutes, both per learner
  // in the plugin store. Minutes tick once a minute while a learner's session is on screen.
  const [dailyGoal, setDailyGoalState] = useState<number | null>(null);
  const [activeMinutes, setActiveMinutesState] = useState<ActiveMinutes | null>(null);
  // The break reminder (break-reminder.ts): this session's continuous active minutes, and the reminder's
  // words while it is up. A banner the learner can close; it never blocks the screen.
  const breakClock = useRef(NEW_BREAK_CLOCK);
  const [breakNotice, setBreakNotice] = useState<string | null>(null);
  const [courses, setCourses] = useState<Course[]>([]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [activeProvider, setActiveProvider] = useState<LLMProvider>("ollama");
  const [craftingTopic, setCraftingTopic] = useState<string | null>(null);
  // A topic handed from Home's Ask box to the new-course flow ("Build a full course" / "Make this a full course").
  const [presetTopic, setPresetTopic] = useState<string | null>(null);
  const [quizContext, setQuizContext] = useState<QuizViewContext | null>(null);
  const [promotionBanner, setPromotionBanner] = useState<number | null>(null);
  // Course whose generation needs to resume — Dashboard consumes this once on mount.
  const [pendingResumeCourse, setPendingResumeCourse] = useState<Course | null>(null);
  // First-run (#92). `null` = not probed yet; setup-check.ts showsSetupGate decides when the gate stands
  // in front of Home. `setupDismissed` covers a missing optional piece the user was told about and chose
  // to carry on without (a missing notebook embedder never shows the gate on its own).
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [setupDismissed, setSetupDismissed] = useState(false);
  // Something blocked use earlier in this launch: the gate stays to say "You're ready to go" once fixed.
  const [setupWasNeeded, setSetupWasNeeded] = useState(false);
  const [ollamaUrl, setOllamaUrl] = useState("http://127.0.0.1:11434");
  const [tourStep, setTourStep] = useState<number | null>(null);
  // Boot-time integrity check (power cuts are routine where OpenEdu runs). Only "damaged" shows a warning.
  const [dbHealth, setDbHealth] = useState<DbHealth | null>(null);
  const [settingsSection, setSettingsSection] = useState<string | undefined>(undefined);
  // Learners. `learners === null` = not loaded yet. `activeLearner === null` = the picker is up and no
  // learner data is loaded. learners.ts autoPickLearner skips the picker only for one learner with no PIN
  // (every new install); several learners or a PIN always get it.
  const [learners, setLearners] = useState<LearnerRow[] | null>(null);
  const [activeLearner, setActiveLearner] = useState<LearnerRow | null>(null);
  const [learnerMenuOpen, setLearnerMenuOpen] = useState(false);
  // The usage mode an earlier version stored, read only: a former class or school limits each learner's
  // own menu (learners.ts learnerMenuActions). OpenEdu never writes it.
  const [legacyUsageMode, setLegacyUsageMode] = useState<string | null>(null);
  // The learner list could not be read at launch (a damaged file, #171). Without this the app would sit
  // blank with no picker and no way to the restore steps. `migration` is the error text when the schema
  // update itself failed (db.ts getDb keeps that failure for the session).
  const [startupFailed, setStartupFailed] = useState<{ migration: string | null } | null>(null);

  const refreshCourses = async () => {
    const learnerId = getActiveLearnerId();
    const c = await getCourses();
    // A switch can land while this was in flight; never show one learner's list to the next.
    if (getActiveLearnerId() === learnerId) setCourses(c);
    return c;
  };

  const reloadLearners = async (): Promise<LearnerRow[]> => {
    const list = await listLearners();
    setLearners(list);
    return list;
  };

  // Everything below is per-session state that must not survive a learner switch. The main area is
  // also keyed by learner id, so every view under it remounts with empty state.
  const resetSession = () => {
    setLearnerMenuOpen(false);
    setCurrentView("dashboard");
    setSelectedCourseId(null);
    setCourseInitialAction(undefined);
    setDailyGoalState(null);
    setActiveMinutesState(null);
    breakClock.current = NEW_BREAK_CLOCK;
    setBreakNotice(null);
    setQuizContext(null);
    setPendingResumeCourse(null);
    setPromotionBanner(null);
    setTourStep(null);
    setReadyCourse(null);
    setCourses([]);
  };

  const enterLearner = async (learner: LearnerRow) => {
    resetSession();
    setActiveLearnerId(learner.id);
    setActiveLearner(learner);
    void touchLearner(learner.id);
    await refreshCourses();
    void getTourSeen(learner.id).then((seen) => {
      if (!seen && getActiveLearnerId() === learner.id) setTourStep(0);
    });
    void Promise.all([getDailyGoal(learner.id), getActiveMinutes(learner.id)]).then(([goal, mins]) => {
      if (getActiveLearnerId() !== learner.id) return;
      setDailyGoalState(goal);
      setActiveMinutesState(mins);
    }).catch(() => { /* the store is a convenience here; Home renders without it */ });
  };

  const chooseDailyGoal = (minutes: number) => {
    if (!activeLearner) return;
    setDailyGoalState(minutes);
    void setDailyGoal(activeLearner.id, minutes).catch(() => { /* keep the in-memory choice */ });
  };

  // One active minute per minute the window is visible with a learner in, on one of the learner's own
  // screens: a minute in Settings is a grown-up's, not the learner's (daily-goal.ts countsTowardGoal).
  // The view is read through viewRef so the timer is not restarted on every navigation. Read-modify-write
  // through the store so a second window or a restart never loses the count; the UI shows the result.
  useEffect(() => {
    if (!activeLearner) return;
    const learnerId = activeLearner.id;
    const grade = normalizeGrade(activeLearner.grade);
    const id = setInterval(() => {
      if (!countsTowardGoal({ visible: document.visibilityState === "visible", view: viewRef.current }) || getActiveLearnerId() !== learnerId) return;
      // The same active minute drives the break reminder's clock (break-reminder.ts).
      const tick = tickBreakClock(breakClock.current, Date.now());
      breakClock.current = tick.clock;
      if (tick.remindAfterHours !== null) setBreakNotice(breakReminder(tick.remindAfterHours, grade));
      void getActiveMinutes(learnerId).then(async (rec) => {
        const next = tickActiveMinutes(rec, new Date());
        await setActiveMinutes(learnerId, next);
        if (getActiveLearnerId() === learnerId) setActiveMinutesState(next);
      }).catch(() => { /* a failed tick costs one minute of credit, nothing else */ });
    }, 60_000);
    return () => clearInterval(id);
  }, [activeLearner]);

  const leaveLearner = () => {
    setActiveLearnerId(null);
    setActiveLearner(null);
    resetSession();
  };

  // Launch, and after a delete (which may leave one learner with no PIN): one learner with no PIN is
  // entered straight away; otherwise the picker lists everyone and asks each PIN.
  const enterOrPick = async () => {
    const list = await reloadLearners();
    const auto = autoPickLearner(list);
    if (auto) await enterLearner(auto);
  };

  const startUp = async () => {
    setStartupFailed(null);
    try {
      setLegacyUsageMode(await getLegacyUsageMode());
      await enterOrPick();
    } catch (e) {
      console.error("startup failed", e);
      setStartupFailed({ migration: isMigrationError(e) ? errorText(e) : null });
    }
  };

  const openSettings = (section?: string) => { setSettingsSection(section); setCurrentView("settings"); };

  const refreshProvider = async () => {
    const cfg = await getLLMProvider();
    setActiveProvider(cfg.provider);
    setOllamaUrl(cfg.ollamaUrl);
  };

  // Probe on launch and after any settings change — a user who fixes the provider should not have to
  // restart to be believed.
  const recheckSetup = async () => {
    let status: SetupStatus;
    try { status = await probeEnvironment(); }
    catch { setSetup(null); return; } // a failed probe must never gate the app; that would be the old lie inverted
    setSetup(status);
    if (!status.ready) setSetupWasNeeded(true);
    void warmTutorInBackground(status); // load the model now, so Create course doesn't wait for it
  };

  useEffect(() => {
    void startUp();
    refreshProvider();
    void recheckSetup();
    void checkDatabaseHealth().then(setDbHealth);
  }, []);

  // Closing the app first saves any Notebook note still waiting for its autosave (Alt+F4 closes with no
  // blur; note-autosave.ts, at most 3 s), then unloads the models it used, so 4–5 GB is not held for the
  // rest of keep_alive (llm.ts OLLAMA_KEEP_ALIVE, 30 minutes) on an 8 GB computer. The window closes once
  // this resolves, at most OLLAMA_UNLOAD_TIMEOUT_MS after the save.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let gone = false;
    getCurrentWindow().onCloseRequested(async () => { await savePendingEdits(); await unloadOllamaModels(); })
      .then((u) => { if (gone) u(); else unlisten = u; })
      .catch((e) => log.warn("App", "could not watch for the window closing", e));
    return () => { gone = true; unlisten?.(); };
  }, []);

  const advanceTour = () => {
    setTourStep((s) => {
      const next = (s ?? 0) + 1;
      if (next >= TOUR_STEPS.length) { if (activeLearner) void setTourSeen(activeLearner.id, true); return null; }
      return next;
    });
  };
  const skipTour = () => { if (activeLearner) void setTourSeen(activeLearner.id, true); setTourStep(null); };

  const handleBootComplete = useCallback(() => {
    setBooted(true);
  }, []);

  // The ready notice goes once its course is open, by any route (course-ready.ts readyNoticeAfter),
  // including a build that finished while that course was already on screen.
  useEffect(() => {
    setReadyCourse((r) => readyNoticeAfter(r, currentView, selectedCourseId));
  }, [currentView, selectedCourseId, readyCourse]);

  const openCourse = (courseId: string, initialAction?: NextStepAction) => {
    setCourseInitialAction(initialAction);
    setSelectedCourseId(courseId);
    setCurrentView("course");
  };

  const openQuiz = (ctx: QuizViewContext) => {
    setQuizContext(ctx);
    setCurrentView("quiz");
  };

  const openPromotionTest = (ctx: QuizViewContext) => {
    setQuizContext(ctx);
    setCurrentView("promotion-test");
  };

  const closeQuiz = () => {
    setQuizContext(null);
    setCurrentView("course");
  };

  const handlePromotionPassed = (nextLevel: number | null) => {
    refreshCourses();
    closeQuiz();
    // null = course completed (the capstone already celebrated) — skip the level-up banner.
    if (nextLevel !== null) {
      setPromotionBanner(nextLevel);
      setTimeout(() => setPromotionBanner(null), 6000);
    }
  };

  const onCourseCreated = async (courseId: string) => {
    const list = await refreshCourses();
    if (opensWhenBuilt(viewRef.current)) { openCourse(courseId); return; }
    setReadyCourse({ id: courseId, title: list.find((c) => c.id === courseId)?.title });
  };

  const handleDeleteCourse = async (courseId: string) => {
    await deleteCourse(courseId);
    await refreshCourses();
    setReadyCourse((r) => (r?.id === courseId ? null : r));
    if (selectedCourseId === courseId) {
      setSelectedCourseId(null);
      setCurrentView("dashboard");
    }
  };

  const handleResumeCourse = (courseId: string) => {
    const course = courses.find((c) => c.id === courseId);
    if (!course) return;
    setPendingResumeCourse(course);
    setCurrentView("create");
  };

  const isFullscreenView = currentView === "quiz" || currentView === "promotion-test";

  return (
    <div
      className="flex flex-col h-screen w-screen bg-bg overflow-hidden"
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* A link that leaves the app never navigates the window; its address is shown to copy instead. */}
      {/* Keyed by learner: a link one learner clicked is never left on screen for the next (Switch learner). */}
      <OutsideLinkNote key={activeLearner?.id ?? "none"} />

      {/* Boot sequence — unmounts after splash */}
      {!booted && <BootSequence onComplete={handleBootComplete} />}

      {/* Main UI */}
      {booted && (
        <>
          {/* Shown over the full-screen quiz and level test too, so the window can always be closed
              (decorations: false; these are the only window controls). There it keeps only those: no
              Settings or learner menu to leave a test through. */}
          <Titlebar
            provider={activeProvider}
            ollama={setup?.ollama}
            onGoSettings={activeLearner && !isFullscreenView ? () => openSettings() : undefined}
            learnerName={activeLearner && learners && !isFullscreenView && needsPicker(learners) ? activeLearner.name : undefined}
            onOpenLearner={activeLearner && !isFullscreenView ? () => setLearnerMenuOpen(true) : undefined}
          />

          {startupFailed && <StartupFailed migrationError={startupFailed.migration} onRetry={() => { void startUp(); }} />}

          {!activeLearner && learners && (
            <LearnerPicker learners={learners} onEnter={(l) => { void enterLearner(l); void reloadLearners(); }} />
          )}

          {activeLearner && (
          <div key={activeLearner.id} className="flex flex-1 min-h-0">
            {/* The course list owns the left column everywhere EXCEPT inside a course, where it is
                the one list you do not need — you are already in the thing it selects. In course
                view CourseView takes the column for its own navigation (tabs, threads, notes), and
                the way back to the list is the header's back arrow. */}
            {!isFullscreenView && currentView !== "course" && (
              <Sidebar
                courses={courses}
                selectedCourseId={selectedCourseId}
                collapsed={sidebarCollapsed}
                onToggle={() => setSidebarCollapsed(!sidebarCollapsed)}
                onSelectCourse={openCourse}
                onDeleteCourse={handleDeleteCourse}
                onResumeCourse={handleResumeCourse}
                onGoHome={() => { setCurrentView("dashboard"); refreshProvider(); }}
              />
            )}

            <main className="flex-1 flex flex-col overflow-hidden min-h-0">
              {dbHealth?.status === "damaged" && (
                <DataDamagedBanner
                  onHowToRestore={() => openSettings("learner-data")}
                  onDismiss={() => setDbHealth(null)}
                />
              )}

              <TutorWarmingBanner overlay={isFullscreenView} />

              {promotionBanner !== null && (
                <div className="flex items-center justify-between px-4 py-2 border-b text-sm text-phosphor-ink shrink-0" style={{ background: "rgb(var(--phosphor-rgb)/0.10)", borderColor: "rgb(var(--phosphor-rgb)/0.30)" }}>
                  <span className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-phosphor animate-pulse shrink-0" />
                    <span>Level up! Advanced to <strong>Level {promotionBanner}</strong> — keep going.</span>
                  </span>
                  <button onClick={() => setPromotionBanner(null)} aria-label="Dismiss" className="text-phosphor-bright hover:text-phosphor text-lg leading-none">✕</button>
                </div>
              )}

              {breakNotice && (
                <div
                  role="status"
                  className="flex items-center justify-between gap-3 px-4 py-2 border-b border-[var(--rule)] text-sm text-phosphor-ink shrink-0"
                  style={{ background: "rgb(var(--phosphor-rgb)/0.04)" }}
                >
                  <span className="flex items-center gap-2.5">
                    <span className="w-2 h-2 rounded-full bg-phosphor shrink-0" />
                    <span>{breakNotice}</span>
                  </span>
                  <button onClick={() => setBreakNotice(null)} aria-label="Dismiss" className="text-phosphor-bright hover:text-phosphor text-lg leading-none">✕</button>
                </div>
              )}

              {craftingTopic && currentView !== "create" && !isFullscreenView && (
                <button
                  onClick={() => setCurrentView("create")}
                  className="flex items-center gap-2.5 px-4 py-2 border-b border-[var(--rule)] text-sm text-phosphor-ink hover:bg-[rgb(var(--phosphor-rgb)/0.06)] transition-colors shrink-0"
                  style={{ background: "rgb(var(--phosphor-rgb)/0.04)" }}
                >
                  <span className="w-2 h-2 rounded-full bg-phosphor animate-pulse shrink-0" />
                  <span>Building <strong>{craftingTopic}</strong> — click to watch</span>
                </button>
              )}

              {readyCourse && !isFullscreenView && (
                <div
                  role="status"
                  className="flex items-center justify-between gap-3 px-4 py-2 border-b border-[var(--rule)] text-sm text-phosphor-ink shrink-0"
                  style={{ background: "rgb(var(--phosphor-rgb)/0.04)" }}
                >
                  <span className="flex items-center gap-2.5">
                    <span className="w-2 h-2 rounded-full bg-phosphor shrink-0" />
                    <span>{readyNotice(readyCourse.title)}</span>
                  </span>
                  <span className="flex items-center gap-3">
                    <button onClick={() => openCourse(readyCourse.id)} className="font-medium text-phosphor-bright hover:text-phosphor">Open</button>
                    <button onClick={() => setReadyCourse(null)} aria-label="Dismiss" className="text-phosphor-bright hover:text-phosphor text-lg leading-none">✕</button>
                  </span>
                </div>
              )}

              {currentView === "dashboard" && setup && showsSetupGate(setup, setupDismissed, setupWasNeeded) && (
                <SetupGate
                  status={setup}
                  ollamaUrl={ollamaUrl}
                  onRecheck={() => { void recheckSetup(); }}
                  onOpenSettings={() => openSettings()}
                  onDismiss={() => setSetupDismissed(true)}
                />
              )}

              {currentView === "dashboard" && !showsSetupGate(setup, setupDismissed, setupWasNeeded) && (
                <Home
                  learnerName={activeLearner.name}
                  courses={courses}
                  dailyGoal={dailyGoal}
                  onChooseGoal={chooseDailyGoal}
                  minutesToday={minutesToday(activeMinutes, new Date())}
                  onContinue={openCourse}
                  onOpenCourse={openCourse}
                  onResumeCourse={handleResumeCourse}
                  onStartNew={(topic) => { setPresetTopic(topic ?? null); setCurrentView("create"); }}
                  grade={normalizeGrade(activeLearner.grade)}
                />
              )}

              {/* The new-course flow stays mounted (hidden) off its view so a build in progress keeps running. */}
              <div className={`flex-1 min-h-0 flex flex-col ${currentView !== "create" ? "hidden" : ""}`}>
                <Dashboard
                  grade={normalizeGrade(activeLearner.grade)}
                  onCancel={() => setCurrentView("dashboard")}
                  onCourseCreated={onCourseCreated}
                  onCreationStart={(topic) => setCraftingTopic(topic)}
                  onCreationEnd={() => setCraftingTopic(null)}
                  resumeCourse={pendingResumeCourse}
                  onResumeConsumed={() => setPendingResumeCourse(null)}
                  presetTopic={presetTopic}
                  onPresetConsumed={() => setPresetTopic(null)}
                />
              </div>

              {currentView === "course" && selectedCourseId && (
                <CourseView
                  key={selectedCourseId}
                  courseId={selectedCourseId}
                  initialAction={courseInitialAction}
                  onInitialActionConsumed={() => setCourseInitialAction(undefined)}
                  onBack={() => setCurrentView("dashboard")}
                  onOpenQuiz={openQuiz}
                  onOpenPromotionTest={openPromotionTest}
                  learnerId={activeLearner.id}
                  grade={normalizeGrade(activeLearner.grade)}
                />
              )}
              {currentView === "settings" && (
                <Settings
                  key={settingsSection ?? "default"}
                  initialSectionId={settingsSection}
                  onSaved={() => { void refreshProvider(); void recheckSetup(); }}
                  learner={{
                    id: activeLearner.id,
                    name: activeLearner.name,
                    learners: learners ?? [],
                    grade: normalizeGrade(activeLearner.grade),
                    setGrade: async (grade) => {
                      await setLearnerGrade(activeLearner.id, grade);
                      const list = await reloadLearners();
                      const me = list.find((l) => l.id === activeLearner.id);
                      if (me) setActiveLearner(me);
                    },
                    rename: async (name) => {
                      await renameLearner(activeLearner.id, name);
                      const list = await reloadLearners();
                      const me = list.find((l) => l.id === activeLearner.id);
                      if (me) setActiveLearner(me);
                    },
                  }}
                />
              )}
              {currentView === "quiz" && quizContext && (
                <QuizFullScreen context={quizContext} onClose={closeQuiz} grade={normalizeGrade(activeLearner.grade)} />
              )}
              {currentView === "promotion-test" && quizContext && (
                <PromotionTestFullScreen
                  context={quizContext}
                  grade={normalizeGrade(activeLearner.grade)}
                  onClose={closeQuiz}
                  onPassed={handlePromotionPassed}
                />
              )}
            </main>
          </div>
          )}

          {learnerMenuOpen && activeLearner && learners && (
            <LearnerMenu
              learner={activeLearner}
              learners={learners}
              legacyUsageMode={legacyUsageMode}
              busyReason={craftingTopic ? `Wait for "${craftingTopic}" to finish building before switching or deleting learners.` : null}
              onClose={() => setLearnerMenuOpen(false)}
              onSwitch={() => { leaveLearner(); void reloadLearners(); }}
              onChanged={async () => {
                const list = await reloadLearners();
                const me = list.find((l) => l.id === activeLearner.id);
                if (me) setActiveLearner(me);
              }}
              onDeleted={() => { leaveLearner(); void enterOrPick(); }}
            />
          )}

          {tourStep !== null && activeLearner && !isFullscreenView && tourMayShow(setup, setupDismissed, setupWasNeeded) && (
            <TourOverlay step={tourStep} onNext={advanceTour} onSkip={skipTour} />
          )}
        </>
      )}
    </div>
  );
}
