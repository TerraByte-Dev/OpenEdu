// Ask: a one-off question answered as a short interactive explainer, on Home, with no course built.
// The logic (safety gate, draft, self-check, one rewrite) is src/lib/ask/ask.ts; this is the thin shell that
// runs it on the chat model and draws the result. Every interactive part is drawn here from typed data
// (src/lib/ask/explainer.ts); the model never writes markup. "Copy as a web page" copies the same explainer
// as one offline HTML page (src/lib/ask/page-html.ts).

import { useEffect, useMemo, useState } from "react";
import { callLLMStructured, detectModelTier } from "../lib/llm";
import { getChatConfig } from "../lib/store";
import { answerQuestion, type AskResult, type AskStage, type StructuredFn } from "../lib/ask/ask";
import { checkLabel } from "../lib/ask/check";
import { shuffledOrder, type Explainer, type ExplainerCard, type ExplainerCheck, type ExplainerGroup, type ExplainerSlider, type ExplainerTerm, type ExplainerWorked } from "../lib/ask/explainer";
import { evaluate, formatResult, parseFormula } from "../lib/ask/formula";
import { explainerPageHtml } from "../lib/ask/page-html";
import { courseTopicFrom } from "../lib/ask/route";
import { buddyName, buddyWorking } from "../lib/companion/buddy";
import type { SpritePersona } from "../lib/sprites/registry";
import { APP_NAME } from "../lib/product";
import { friendlyError } from "../lib/plain-language";
import type { Grade } from "../lib/grade";
import { CompanionSprite } from "./CompanionSprite";
import { buddyMood } from "../lib/companion/mood";
import MermaidBlock from "./MermaidBlock";
import SafetyNotice from "./SafetyNotice";

interface AskPanelProps {
  question: string;
  grade: Grade | null;
  buddy: SpritePersona;
  onAsk: (question: string) => void;
  onMakeCourse: (topic: string) => void;
  onClose: () => void;
}

export default function AskPanel({ question, grade, buddy, onAsk, onMakeCourse, onClose }: AskPanelProps) {
  const [stage, setStage] = useState<AskStage | null>("writing");
  const [result, setResult] = useState<AskResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const name = buddyName(buddy);

  useEffect(() => {
    const ctl = new AbortController();
    setResult(null); setError(null); setStage("writing");
    (async () => {
      try {
        const config = await getChatConfig();
        const tier = config.modelTier ?? await detectModelTier(config).catch(() => undefined);
        const run: StructuredFn = (messages, opts) => callLLMStructured(messages, config, opts);
        const r = await answerQuestion(question, grade, { write: run, check: run, tier, signal: ctl.signal, onStage: setStage });
        if (!ctl.signal.aborted) { setResult(r); setStage(null); }
      } catch (e) {
        if (!ctl.signal.aborted) { setError(friendlyError(e)); setStage(null); }
      }
    })();
    return () => ctl.abort();
  }, [question, grade]);

  return (
    <section className="rounded-2xl border border-phosphor/40 bg-panel p-6 space-y-5" style={{ boxShadow: "var(--shadow-soft)" }} aria-live="polite">
      <div className="flex items-start gap-3">
        <CompanionSprite
          spriteId={buddy.id}
          size={44}
          mood={buddyMood({ working: !!stage, check: result?.kind === "explainer" ? result.status : null })}
        />
        <div className="flex-1 min-w-0">
          <div className="text-sm text-[var(--ink-faint)]">You asked</div>
          <div className="text-lg text-ink">{question}</div>
        </div>
        <button onClick={onClose} className="text-sm text-[var(--ink-dim)] hover:text-ink" aria-label="Close this answer">Close</button>
      </div>

      {stage && (
        <div className="flex items-center gap-3 text-base text-[var(--ink-dim)]">
          <span className="inline-block w-2 h-2 rounded-full bg-[var(--phosphor)] animate-pulse" />
          {buddyWorking(name, stage)}
        </div>
      )}

      {error && <p className="text-base text-warning">{error}</p>}

      {result?.kind === "safety" && (
        <div className="space-y-3">
          <SafetyNotice large={grade !== null && grade <= 2} />
          <p className="text-base text-ink">{result.reply}</p>
        </div>
      )}

      {result?.kind === "explainer" && (
        <ExplainerView
          e={result.explainer}
          buddyLabel={name}
          statusLine={checkLabel(result.status)}
          disputed={result.disputed.map((d) => d.text)}
          warn={result.status === "disputed" || result.status === "unchecked"}
          onAsk={onAsk}
          onMakeCourse={() => onMakeCourse(courseTopicFrom(question, result.explainer.title))}
          pageHtml={() => explainerPageHtml(result.explainer, result.status, APP_NAME)}
        />
      )}
    </section>
  );
}

function ExplainerView({ e, buddyLabel, statusLine, disputed, warn, onAsk, onMakeCourse, pageHtml }: {
  e: Explainer; buddyLabel: string; statusLine: string; disputed: string[]; warn: boolean;
  onAsk: (q: string) => void; onMakeCourse: () => void; pageHtml: () => string;
}) {
  const [shown, setShown] = useState(1);
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const flagged = (text: string) => disputed.some((d) => text.includes(d));
  // The template's own block. Hands-on ones (do it, then read the steps) come before the steps.
  const firstBlock =
    e.template === "order" && e.order.items.length ? <OrderActivity prompt={e.order.prompt} items={e.order.items} />
    : e.template === "slider" && e.slider.vars.length ? <SliderPlay slider={e.slider} />
    : e.template === "groups" && e.groups.length ? <GroupSort groups={e.groups} />
    : e.template === "worked" && e.worked.steps.length ? <WorkedExample worked={e.worked} />
    : e.template === "match" && e.terms.length >= 3 ? <MatchPairs terms={e.terms} />
    : e.template === "quiz" && e.quiz.length ? <QuizRound quiz={e.quiz} />
    : e.template === "flashcards" && e.cards.length ? <Flashcards cards={e.cards} />
    : null;

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-2xl text-ink font-semibold leading-tight" style={{ fontFamily: "var(--font-display)" }}>{e.title}</h2>
        <p className="mt-3 text-lg text-ink rounded-xl bg-panel-lite/50 border border-[var(--rule)] border-l-4 border-l-[var(--phosphor)] p-4">{e.answer}</p>
      </div>

      {firstBlock}

      <div>
        <h3 className="text-sm text-phosphor-ink font-semibold mb-2">Step by step</h3>
        <ol className="space-y-2">
          {e.steps.slice(0, shown).map((s, i) => (
            <li key={i} className={`rounded-xl border p-4 ${flagged(s.body) ? "border-warning/60 bg-warning-tint" : "border-[var(--rule)] bg-panel"}`}>
              <div className="text-base text-ink font-medium">{i + 1}. {s.heading}</div>
              <p className="text-base text-[var(--ink-dim)] mt-1">{s.body}</p>
            </li>
          ))}
        </ol>
        {shown < e.steps.length && (
          <button className="btn btn-primary mt-3" onClick={() => setShown((n) => n + 1)}>Next step</button>
        )}
      </div>

      {e.diagram && shown >= e.steps.length && <div className="rounded-xl border border-[var(--rule)] bg-panel p-3"><MermaidBlock code={e.diagram} /></div>}

      {e.template === "compare" && e.compare.rows.length > 0 && <CompareTable left={e.compare.left} right={e.compare.right} rows={e.compare.rows} />}

      {e.template === "timeline" && e.timeline.length > 0 && (
        <div>
          <h3 className="text-sm text-phosphor-ink font-semibold mb-2">Timeline</h3>
          <ol className="border-l-2 border-[var(--phosphor)] ml-2 pl-5 space-y-3">
            {e.timeline.map((t, i) => (
              <li key={i} className="relative">
                <span className="absolute -left-[27px] top-1.5 w-3 h-3 rounded-full bg-[var(--phosphor)]" />
                <div className="text-sm font-semibold text-phosphor-ink">{t.when}</div>
                <div className="text-base text-ink">{t.what}</div>
              </li>
            ))}
          </ol>
        </div>
      )}

      {e.terms.length > 0 && e.template !== "match" && (
        <div>
          <h3 className="text-sm text-phosphor-ink font-semibold mb-2">Words to know</h3>
          <div className="flex flex-wrap gap-2">
            {e.terms.map((t, i) => (
              <details key={i} className="rounded-lg border border-[var(--rule)] bg-panel px-3 py-2 text-base">
                <summary className="cursor-pointer text-ink font-medium">{t.term}</summary>
                <p className="text-[var(--ink-dim)] mt-1 max-w-sm">{t.meaning}</p>
              </details>
            ))}
          </div>
        </div>
      )}

      <CheckQuestion buddyLabel={buddyLabel} check={e.check} />

      {e.deeper.length > 0 && (
        <div>
          <h3 className="text-sm text-phosphor-ink font-semibold mb-2">Go deeper</h3>
          <div className="flex flex-wrap gap-2">
            {e.deeper.map((d, i) => <button key={i} className="btn" onClick={() => onAsk(d)}>{d}</button>)}
          </div>
        </div>
      )}

      <div className={`text-sm rounded-lg p-3 ${warn ? "border border-warning/40 bg-warning-tint text-ink" : "text-[var(--ink-faint)]"}`}>
        {statusLine}
        {disputed.length > 0 && (
          <ul className="list-disc ml-5 mt-1">{disputed.map((d, i) => <li key={i}>{d}</li>)}</ul>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary" onClick={onMakeCourse}>Make this a full course</button>
        <button
          className="btn"
          onClick={() => { navigator.clipboard.writeText(pageHtml()).then(() => setCopied("yes")).catch(() => setCopied("failed")); }}
        >
          {copied === "yes" ? "Copied the page" : copied === "failed" ? "Couldn't copy" : "Copy as a web page"}
        </button>
      </div>
    </div>
  );
}

const LEFT = { justifyContent: "flex-start", textAlign: "left" as const, height: "auto", minHeight: 44, whiteSpace: "normal" as const };
function toneStyle(tone: "success" | "warning") {
  return { borderColor: `var(--${tone})`, color: `var(--${tone})`, background: `var(--${tone}-tint)` };
}

function CheckQuestion({ buddyLabel, check }: { buddyLabel: string; check: Explainer["check"] }) {
  const [picked, setPicked] = useState<number | null>(null);
  const right = picked === check.answer_index;
  return (
    <div className="rounded-xl border border-[var(--rule)] bg-panel p-4">
      <h3 className="text-sm text-phosphor-ink font-semibold mb-1">{buddyLabel} asks</h3>
      <p className="text-base text-ink">{check.question}</p>
      <div className="grid gap-2 mt-3">
        {check.choices.map((c, i) => {
          const done = picked !== null;
          // Inline style: Tailwind utilities lose to the unlayered .btn rule (CLAUDE.md › Design system).
          const tone = done && i === check.answer_index ? "success" : done && i === picked ? "warning" : null;
          return (
            <button key={i} aria-disabled={done} onClick={() => { if (!done) setPicked(i); }} className="btn"
              style={{ ...LEFT, ...(tone ? toneStyle(tone) : done ? { opacity: 0.6 } : {}) }}>
              {tone === "success" ? "✓ " : tone === "warning" ? "✗ " : ""}{c}
            </button>
          );
        })}
      </div>
      {picked !== null && (
        <p className="text-base text-ink mt-3"><strong>{right ? "Right. " : "Not quite. "}</strong>{check.why}</p>
      )}
    </div>
  );
}

function CompareTable({ left, right, rows }: { left: string; right: string; rows: Explainer["compare"]["rows"] }) {
  const [open, setOpen] = useState<Set<number>>(new Set());
  const toggle = (i: number) => setOpen((s) => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; });
  return (
    <div>
      <h3 className="text-sm text-phosphor-ink font-semibold mb-1">Side by side</h3>
      <p className="text-sm text-[var(--ink-faint)] mb-2">Guess each row, then click it to check. <button className="text-phosphor-ink" onClick={() => setOpen(new Set(rows.map((_, i) => i)))}>Show all</button></p>
      <table className="w-full text-base border border-[var(--rule)] rounded-xl overflow-hidden">
        <thead><tr className="bg-panel-lite/50"><th /><th className="text-left p-2 text-ink">{left}</th><th className="text-left p-2 text-ink">{right}</th></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} onClick={() => toggle(i)} className="cursor-pointer border-t border-[var(--rule)]">
              <th className="text-left p-2 text-[var(--ink-dim)] font-medium align-top">{r.aspect}</th>
              {[r.left, r.right].map((v, j) => (
                <td key={j} className="p-2 text-ink align-top transition-[filter]" style={{ filter: open.has(i) ? "none" : "blur(5px)" }}>{v}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OrderActivity({ prompt, items }: { prompt: string; items: string[] }) {
  const start = useMemo(() => shuffledOrder(items), [items]);
  const [picks, setPicks] = useState<number[]>([]);
  const [shownRight, setShownRight] = useState(false);
  const done = picks.length === items.length;
  const ok = done && picks.every((v, i) => v === i);
  const order = shownRight ? items.map((_, i) => i) : start;
  return (
    <div className="rounded-xl border border-[var(--rule)] bg-panel p-4">
      <h3 className="text-sm text-phosphor-ink font-semibold mb-1">Your turn</h3>
      <p className="text-base text-ink">{prompt} Click them in order.</p>
      <div className="grid gap-2 mt-3">
        {order.map((i) => {
          const at = shownRight ? i : picks.indexOf(i);
          return (
            <button key={i} aria-disabled={at >= 0 || shownRight} onClick={() => { if (at < 0 && !shownRight) setPicks((p) => [...p, i]); }}
              className="btn" style={{ ...LEFT, ...(done && !shownRight ? toneStyle(ok ? "success" : "warning") : at >= 0 ? { borderColor: "var(--phosphor)", color: "var(--phosphor)" } : {}) }}>
              <span className="inline-block w-6 font-semibold">{at >= 0 ? `${at + 1}.` : ""}</span>{items[i]}
            </button>
          );
        })}
      </div>
      {done && !shownRight && (
        <div className="mt-3 flex items-center gap-3">
          <span className={`text-base font-semibold ${ok ? "text-success" : "text-warning"}`}>{ok ? "All in order. Nice." : "Not quite."}</span>
          {!ok && <><button className="btn" onClick={() => setPicks([])}>Try again</button><button className="btn" onClick={() => setShownRight(true)}>Show me</button></>}
        </div>
      )}
    </div>
  );
}

function SliderPlay({ slider }: { slider: ExplainerSlider }) {
  const ast = useMemo(() => { try { return parseFormula(slider.formula); } catch { return null; } }, [slider.formula]);
  const [vals, setVals] = useState<Record<string, number>>(() => Object.fromEntries(slider.vars.map((v) => [v.name, v.value])));
  let result = "—";
  if (ast) { try { result = formatResult(evaluate(ast, vals)); } catch { /* shown as — */ } }
  return (
    <div className="rounded-xl border border-[var(--rule)] bg-panel p-4">
      <h3 className="text-sm text-phosphor-ink font-semibold mb-1">Try it</h3>
      <p className="text-sm text-[var(--ink-faint)]">{slider.result_label} = <span className="font-lcd">{slider.formula}</span></p>
      <div className="grid gap-4 mt-4">
        {slider.vars.map((v) => (
          <label key={v.name} className="grid gap-1">
            <span className="flex justify-between text-base text-ink">
              <span>{v.label} <span className="text-[var(--ink-faint)] font-lcd text-sm">({v.name})</span></span>
              <span className="font-semibold">{formatResult(vals[v.name])}{v.unit ? ` ${v.unit}` : ""}</span>
            </span>
            <input type="range" min={v.min} max={v.max} step={v.step} value={vals[v.name]} aria-label={v.label}
              onChange={(ev) => setVals((cur) => ({ ...cur, [v.name]: Number(ev.target.value) }))} />
          </label>
        ))}
      </div>
      <div className="mt-4 rounded-lg bg-panel-lite/50 border border-[var(--rule)] p-3 text-center" aria-live="polite">
        <div className="text-sm text-[var(--ink-dim)]">{slider.result_label}</div>
        <div className="text-3xl font-semibold text-ink" style={{ fontFamily: "var(--font-display)" }}>{result}{slider.result_unit ? ` ${slider.result_unit}` : ""}</div>
      </div>
    </div>
  );
}

function GroupSort({ groups }: { groups: ExplainerGroup[] }) {
  const items = useMemo(() => groups.flatMap((g, gi) => g.items.map((text) => ({ text, gi }))), [groups]);
  const order = useMemo(() => shuffledOrder(items.map((i) => i.text)), [items]);
  const [placed, setPlaced] = useState<Record<number, number>>({});
  const [checked, setChecked] = useState(false);
  const all = Object.keys(placed).length === items.length;
  const wrong = items.filter((it, i) => placed[i] !== undefined && placed[i] !== it.gi).length;
  return (
    <div className="rounded-xl border border-[var(--rule)] bg-panel p-4">
      <h3 className="text-sm text-phosphor-ink font-semibold mb-1">Your turn</h3>
      <p className="text-base text-ink">Sort each one into a group, then check.</p>
      <div className="grid gap-2 mt-3">
        {order.map((i) => {
          const it = items[i];
          const tone = checked ? (placed[i] === it.gi ? "success" : "warning") : null;
          return (
            <div key={i} className="flex flex-wrap items-center gap-2 rounded-lg border p-2" style={tone ? toneStyle(tone) : { borderColor: "var(--rule)" }}>
              <span className="flex-1 min-w-[8rem] text-base text-ink">{tone === "success" ? "✓ " : tone === "warning" ? "✗ " : ""}{it.text}</span>
              {groups.map((g, gi) => (
                <button key={gi} className="btn" aria-pressed={placed[i] === gi}
                  style={{ minHeight: 36, padding: "4px 14px", ...(placed[i] === gi ? { borderColor: "var(--phosphor)", color: "var(--phosphor)", background: "var(--phosphor-dim)" } : {}) }}
                  onClick={() => { setChecked(false); setPlaced((p) => ({ ...p, [i]: gi })); }}>
                  {g.name}
                </button>
              ))}
            </div>
          );
        })}
      </div>
      <div className="mt-3 flex items-center gap-3">
        <button className="btn btn-primary" aria-disabled={!all} onClick={() => { if (all) setChecked(true); }} style={all ? {} : { opacity: 0.5 }}>Check</button>
        {checked && <span className={`text-base font-semibold ${wrong ? "text-warning" : "text-success"}`}>{wrong ? `${wrong} to fix. Move them and check again.` : "All sorted. Nice."}</span>}
        {checked && wrong > 0 && <button className="btn" onClick={() => setPlaced(Object.fromEntries(items.map((it, i) => [i, it.gi])))}>Show me</button>}
      </div>
    </div>
  );
}

function WorkedExample({ worked }: { worked: ExplainerWorked }) {
  const [shown, setShown] = useState(0);
  const done = shown >= worked.steps.length;
  return (
    <div className="rounded-xl border border-[var(--rule)] bg-panel p-4">
      <h3 className="text-sm text-phosphor-ink font-semibold mb-1">Work it through</h3>
      <p className="text-lg text-ink font-medium">{worked.problem}</p>
      <ol className="mt-3 space-y-3">
        {worked.steps.slice(0, Math.min(shown + 1, worked.steps.length)).map((w, i) => (
          <li key={i} className="rounded-lg border border-[var(--rule)] p-3">
            <div className="text-base text-[var(--ink-dim)]">{i + 1}. {w.prompt}</div>
            {i < shown
              ? <div className="text-base text-ink mt-1 font-medium">{w.work}</div>
              : <button className="btn mt-2" onClick={() => setShown((n) => n + 1)}>Try it on paper, then show me</button>}
          </li>
        ))}
      </ol>
      {done && <p className="mt-3 text-lg font-semibold" style={{ color: "var(--success)" }}>Answer: {worked.answer}</p>}
    </div>
  );
}

function MatchPairs({ terms }: { terms: ExplainerTerm[] }) {
  const order = useMemo(() => shuffledOrder(terms.map((t) => t.meaning)), [terms]);
  const [picked, setPicked] = useState<number | null>(null);
  const [matched, setMatched] = useState<Set<number>>(new Set());
  const [miss, setMiss] = useState<number | null>(null);
  const [misses, setMisses] = useState(0);
  const done = matched.size === terms.length;
  const choose = (m: number) => {
    if (picked === null || matched.has(m)) return;
    if (m === picked) { setMatched((s) => new Set(s).add(m)); setPicked(null); setMiss(null); }
    else { setMiss(m); setMisses((n) => n + 1); }
  };
  const pill = (on: boolean, ok: boolean, bad: boolean) => ({ ...LEFT, ...(ok ? toneStyle("success") : bad ? toneStyle("warning") : on ? { borderColor: "var(--phosphor)", color: "var(--phosphor)", background: "var(--phosphor-dim)" } : {}) });
  return (
    <div className="rounded-xl border border-[var(--rule)] bg-panel p-4">
      <h3 className="text-sm text-phosphor-ink font-semibold mb-1">Your turn</h3>
      <p className="text-base text-ink">Pick a word, then the meaning that goes with it.</p>
      <div className="grid sm:grid-cols-2 gap-4 mt-3">
        <div className="grid gap-2 content-start">
          {terms.map((t, i) => (
            <button key={i} className="btn" aria-pressed={picked === i} aria-disabled={matched.has(i)}
              onClick={() => { if (!matched.has(i)) { setPicked(i); setMiss(null); } }}
              style={pill(picked === i, matched.has(i), false)}>{matched.has(i) ? "✓ " : ""}{t.term}</button>
          ))}
        </div>
        <div className="grid gap-2 content-start">
          {order.map((m) => (
            <button key={m} className="btn" aria-disabled={matched.has(m) || picked === null} onClick={() => choose(m)}
              style={{ ...pill(false, matched.has(m), miss === m), ...(picked === null && !matched.has(m) ? { opacity: 0.75 } : {}) }}>{terms[m].meaning}</button>
          ))}
        </div>
      </div>
      <p className="mt-3 text-base font-semibold" aria-live="polite" style={{ color: done ? "var(--success)" : miss !== null ? "var(--warning)" : "var(--ink-dim)" }}>
        {done ? (misses ? `All matched, with ${misses} wrong ${misses === 1 ? "try" : "tries"} on the way.` : "All matched first time. Nice.") : miss !== null ? "Not that one. Try another meaning." : `${matched.size} of ${terms.length} matched`}
      </p>
    </div>
  );
}

function QuizRound({ quiz }: { quiz: ExplainerCheck[] }) {
  const [at, setAt] = useState(0);
  const [picked, setPicked] = useState<number | null>(null);
  const [score, setScore] = useState(0);
  const finished = at >= quiz.length;
  if (finished) {
    return (
      <div className="rounded-xl border border-[var(--rule)] bg-panel p-4 text-center">
        <h3 className="text-sm text-phosphor-ink font-semibold mb-1">Quiz done</h3>
        <div className="text-3xl font-semibold text-ink" style={{ fontFamily: "var(--font-display)" }}>{score} of {quiz.length}</div>
        <p className="text-base text-[var(--ink-dim)] mt-1">{score === quiz.length ? "Every one right." : "Read the steps below, then try again."}</p>
        <button className="btn mt-3" onClick={() => { setAt(0); setPicked(null); setScore(0); }}>Try again</button>
      </div>
    );
  }
  const q = quiz[at];
  const done = picked !== null;
  return (
    <div className="rounded-xl border border-[var(--rule)] bg-panel p-4">
      <div className="flex justify-between items-baseline">
        <h3 className="text-sm text-phosphor-ink font-semibold">Quick quiz</h3>
        <span className="text-sm text-[var(--ink-faint)]">Question {at + 1} of {quiz.length} · {score} right</span>
      </div>
      <p className="text-base text-ink mt-1">{q.question}</p>
      <div className="grid gap-2 mt-3">
        {q.choices.map((c, i) => {
          const tone = done && i === q.answer_index ? "success" : done && i === picked ? "warning" : null;
          return (
            <button key={i} className="btn" aria-disabled={done}
              onClick={() => { if (!done) { setPicked(i); if (i === q.answer_index) setScore((n) => n + 1); } }}
              style={{ ...LEFT, ...(tone ? toneStyle(tone) : done ? { opacity: 0.6 } : {}) }}>
              {tone === "success" ? "✓ " : tone === "warning" ? "✗ " : ""}{c}
            </button>
          );
        })}
      </div>
      {done && (
        <div className="mt-3">
          <p className="text-base text-ink"><strong>{picked === q.answer_index ? "Right. " : "Not quite. "}</strong>{q.why}</p>
          <button className="btn btn-primary mt-3" onClick={() => { setAt((n) => n + 1); setPicked(null); }}>{at + 1 < quiz.length ? "Next question" : "See my score"}</button>
        </div>
      )}
    </div>
  );
}

function Flashcards({ cards }: { cards: ExplainerCard[] }) {
  const start = useMemo(() => cards.map((_, i) => i), [cards]);
  const [queue, setQueue] = useState<number[]>(start);
  const [flipped, setFlipped] = useState(false);
  const [rounds, setRounds] = useState(0);
  const known = cards.length - queue.length;
  if (!queue.length) {
    return (
      <div className="rounded-xl border border-[var(--rule)] bg-panel p-4 text-center">
        <h3 className="text-sm text-phosphor-ink font-semibold mb-1">Flashcards</h3>
        <p className="text-lg font-semibold" style={{ color: "var(--success)" }}>All {cards.length} known.</p>
        <p className="text-sm text-[var(--ink-faint)]">{rounds} flips in all.</p>
        <button className="btn mt-3" onClick={() => { setQueue(start); setFlipped(false); setRounds(0); }}>Start over</button>
      </div>
    );
  }
  const c = cards[queue[0]];
  const next = (gotIt: boolean) => {
    setQueue((q) => (gotIt ? q.slice(1) : [...q.slice(1), q[0]]));
    setFlipped(false); setRounds((n) => n + 1);
  };
  return (
    <div className="rounded-xl border border-[var(--rule)] bg-panel p-4">
      <div className="flex justify-between items-baseline">
        <h3 className="text-sm text-phosphor-ink font-semibold">Flashcards</h3>
        <span className="text-sm text-[var(--ink-faint)]">{known} of {cards.length} known</span>
      </div>
      <button className="w-full mt-3 rounded-xl border-2 p-8 text-center transition-colors"
        style={{ borderColor: flipped ? "var(--phosphor)" : "var(--rule-strong)", background: flipped ? "var(--phosphor-dim)" : "var(--panel)", minHeight: 140 }}
        onClick={() => setFlipped((f) => !f)} aria-label={flipped ? "Card back. Click to see the front." : "Card front. Click to flip."}>
        <div className="text-sm text-[var(--ink-faint)]">{flipped ? "Answer" : "Say it, then flip"}</div>
        <div className="text-2xl text-ink font-semibold mt-2" style={{ fontFamily: "var(--font-display)" }}>{flipped ? c.back : c.front}</div>
      </button>
      <div className="mt-3 flex gap-2 justify-center">
        {flipped
          ? <><button className="btn" onClick={() => next(false)}>Again</button><button className="btn btn-primary" onClick={() => next(true)}>Got it</button></>
          : <button className="btn btn-primary" onClick={() => setFlipped(true)}>Flip</button>}
      </div>
    </div>
  );
}
