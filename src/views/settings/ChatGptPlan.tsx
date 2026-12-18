// Settings › Provider & Models, with OpenAI picked: pay for OpenAI with an API key, or with the family's
// ChatGPT plan through "Continue with ChatGPT" (src/lib/chatgpt-plan/). The wording follows OpenAI's
// UI guidelines: the button says "Continue with ChatGPT", a plan in use says "Using ChatGPT plan" with a
// "Manage usage" link, and the first sign-in shows "You're using your ChatGPT plan" once.
//
// The privacy confirm for OpenAI was already accepted to reach this section (the provider pick), and the
// plan sends OpenAI the same things an API key does.

import { useEffect, useState } from "react";
import { getOpenAIAuth, setOpenAIAuth } from "../../lib/store";
import {
  cancelSignIn, markPlanWelcomed, planModels, planStatus, signInWithChatGPT, signOutOfChatGPT,
} from "../../lib/chatgpt-plan/session";
import { MANAGE_USAGE_URL, type PlanModel } from "../../lib/chatgpt-plan/protocol";
import { APP_NAME } from "../../lib/product";
import { Section, SettingRow, SegmentedControl } from "./primitives";

interface Props {
  chatModel: string;
  onModel: (model: string) => void;
  onChanged: () => void;
}

export default function ChatGptPlan({ chatModel, onModel, onChanged }: Props) {
  const [mode, setMode] = useState<"key" | "plan">("key");
  const [status, setStatus] = useState<Awaited<ReturnType<typeof planStatus>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [models, setModels] = useState<PlanModel[] | null>(null);
  const [welcome, setWelcome] = useState(false);

  const refresh = async () => {
    const st = await planStatus();
    setStatus(st);
    if (st.signedIn && st.planEnabled) planModels().then(setModels).catch(() => setModels([]));
  };
  useEffect(() => { void getOpenAIAuth().then(setMode); void refresh(); }, []);

  const pickMode = async (m: "key" | "plan") => {
    setMode(m);
    await setOpenAIAuth(m);
    onChanged();
  };

  const signIn = async () => {
    setBusy(true); setError(null); setLink(null);
    try {
      await signInWithChatGPT(APP_NAME, { onUrl: setLink });
      await setOpenAIAuth("plan");
      setMode("plan");
      const st = await planStatus();
      if (!st.welcomed && st.planEnabled) setWelcome(true);
      await refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false); setLink(null);
    }
  };

  const signOut = async () => {
    await signOutOfChatGPT();
    await setOpenAIAuth("key");
    setMode("key"); setModels(null);
    await refresh();
    onChanged();
  };

  return (
    <Section
      title="Pay for OpenAI with"
      description="An API key bills OpenAI's developer platform. Your ChatGPT plan uses the Plus or Pro subscription your family already has, with no API key."
      keywords="chatgpt plan subscription plus pro sign in continue with chatgpt openai billing api key"
    >
      <SegmentedControl options={[{ id: "key", label: "API key" }, { id: "plan", label: "ChatGPT plan" }]} value={mode} onChange={(m) => void pickMode(m)} />

      {mode === "plan" && (
        <div className="mt-4 space-y-4">
          {!status?.signedIn && (
            <SettingRow label="ChatGPT account" help="A grown-up signs in once, in the browser. ChatGPT asks them to allow this app to use the plan.">
              {!busy ? (
                <button onClick={() => void signIn()} className="btn" style={{ background: "#000", color: "#fff", borderColor: "#000" }}>
                  Continue with ChatGPT
                </button>
              ) : (
                <div className="space-y-2">
                  <p className="text-sm text-ink">Finish signing in in your browser, then come back here.</p>
                  {link && (
                    <p className="text-xs text-[var(--ink-faint)]">
                      If no browser opened, copy this address into one:{" "}
                      <button className="text-phosphor-ink underline" onClick={() => void navigator.clipboard.writeText(link)}>Copy the sign-in address</button>
                    </p>
                  )}
                  <button className="btn" onClick={() => void cancelSignIn()}>Cancel</button>
                </div>
              )}
              {error && <p className="mt-2 text-sm text-danger">{error}</p>}
            </SettingRow>
          )}

          {status?.signedIn && (
            <>
              {welcome && (
                <div className="rounded-xl border border-[var(--phosphor)] bg-panel-tint p-4">
                  <h3 className="text-base font-semibold text-ink">You're using your ChatGPT plan</h3>
                  <p className="text-sm text-[var(--ink-dim)] mt-1">
                    {APP_NAME}'s tutoring now counts toward the ChatGPT plan's usage instead of an API key. A grown-up can set a limit for this app in ChatGPT.
                  </p>
                  <button className="btn btn-primary mt-3" onClick={() => { setWelcome(false); void markPlanWelcomed(); }}>Got it</button>
                </div>
              )}
              <SettingRow label="ChatGPT account">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-sm text-ink">{status.email || "Signed in"}</span>
                  {status.planEnabled
                    ? <span className="text-sm text-success">Using ChatGPT plan</span>
                    : <span className="text-sm text-warning">Plan use wasn't allowed at sign-in</span>}
                  <a href={MANAGE_USAGE_URL} className="text-sm text-phosphor-ink underline">Manage usage</a>
                  <button className="btn" onClick={() => void signOut()}>Sign out</button>
                </div>
                {!status.planEnabled && (
                  <div className="mt-2">
                    <p className="text-xs text-[var(--ink-faint)]">Sign in again and allow plan use, or switch back to an API key.</p>
                    <button className="btn mt-2" disabled={busy} onClick={() => void signIn()}>Continue with ChatGPT</button>
                  </div>
                )}
                {error && <p className="mt-2 text-sm text-danger">{error}</p>}
              </SettingRow>
              {status.planEnabled && (
                <SettingRow label="Model on your plan" help="The models this ChatGPT account can use. The tutor and the course builder both use it.">
                  {models === null ? <span className="text-sm text-[var(--ink-faint)]">Loading the models…</span>
                    : models.length === 0 ? <span className="text-sm text-[var(--ink-faint)]">Couldn't load the models. Try again later.</span>
                    : (
                      <select className="cf-input" value={models.some((m) => m.slug === chatModel) ? chatModel : ""} onChange={(e) => onModel(e.target.value)}>
                        {!models.some((m) => m.slug === chatModel) && <option value="" disabled>Pick a model</option>}
                        {models.map((m) => <option key={m.slug} value={m.slug}>{m.displayName}</option>)}
                      </select>
                    )}
                </SettingRow>
              )}
            </>
          )}
        </div>
      )}
    </Section>
  );
}
