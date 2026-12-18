import { Store } from "@tauri-apps/plugin-store";
import { invoke } from "@tauri-apps/api/core";
import type { LLMConfig, LLMProvider } from "../types";
import {
  STORE_FILE, STORE_KEYS, apiKeyStoreKey, learnerStoreKey, LEARNER_SCOPED_KEYS,
  modelStoreKey, legacyModelKeyMoves, LEGACY_MODEL_STORE_KEYS, type ModelRole,
} from "./store-keys";
import { PROVIDERS, defaultGenerationModel, defaultChatModel, defaultEmbeddingModel, resolveStoredModel } from "./models";
import { detectModelProfile, detectModelTier, getOllamaModels, type ModelProfile } from "./llm";
import { resolveReviewConfig, type ProviderCredentials, type ReviewKind } from "./content-review";
import { DEFAULT_CONTEXT_TOKENS, MIN_CONTEXT_TOKENS, MAX_CONTEXT_TOKENS } from "./kernel/budget";
import type { RetrievalMode } from "./kernel/ground";
import { normalizeGoal, type ActiveMinutes } from "./daily-goal";
import { isLocalModel, parseNoticesSeen, withNoticeSeen, type NoticeMark } from "./privacy";
import type { LessonsNoteInput } from "./ai-notice";

let store: Store | null = null;

async function getStore(): Promise<Store> {
  if (!store) {
    store = await Store.load(STORE_FILE);
  }
  return store;
}

// Total physical RAM from src-tauri/src/system.rs, asked once per session (it cannot change while the
// app runs). null when there is no Tauri (vite in a browser) or the OS call failed; models.ts then
// keeps the pre-RAM default. Only consulted when no model is stored, so a choice made in Settings is
// never replaced by it.
let memoryBytes: Promise<number | null> | null = null;
export function systemMemoryBytes(): Promise<number | null> {
  if (!memoryBytes) memoryBytes = invoke<number | null>("system_memory_bytes").catch(() => null);
  return memoryBytes;
}

// What Ollama has pulled, for the default pick (models.ts defaultOllamaModel). Asked on every resolve
// and not cached: the setup gate's "download model" fix pulls a model mid-session, and the next resolve
// has to see it. Only reached when no model is stored, so a configured install never makes this call.
// null when Ollama could not be asked, so the RAM pick stands.
async function installedOllamaModels(ollamaUrl: string): Promise<string[] | null> {
  const tags = await getOllamaModels(ollamaUrl);
  return tags.error ? null : tags.models;
}

// Shared provider/key config. A value that is not one of the three providers (a hand-edited or imported
// settings file) reads as Ollama, the default, rather than failing every model lookup.
export async function getLLMProvider(): Promise<{ provider: LLMProvider; apiKey?: string; ollamaUrl: string; openaiPlan?: boolean }> {
  const s = await getStore();
  const stored = await s.get<unknown>(STORE_KEYS.provider);
  const provider = PROVIDERS.find((p) => p.id === stored)?.id ?? "ollama";
  const rawKey = await s.get<string>(apiKeyStoreKey(provider));
  const apiKey = rawKey ? rawKey.trim() : undefined;
  const ollamaUrl = (await s.get<string>(STORE_KEYS.ollamaUrl)) ?? "http://127.0.0.1:11434";
  if (provider === "openai" && (await getOpenAIAuth()) === "plan") return { provider, ollamaUrl, openaiPlan: true };
  return { provider, apiKey, ollamaUrl };
}

/** How OpenAI is paid for: an API key, or the family's ChatGPT plan (src/lib/chatgpt-plan/). */
export async function getOpenAIAuth(): Promise<"key" | "plan"> {
  return (await (await getStore()).get<string>(STORE_KEYS.openaiAuth)) === "plan" ? "plan" : "key";
}

export async function setOpenAIAuth(mode: "key" | "plan"): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.openaiAuth, mode);
  await s.save();
}

// Generation model (course creation, syllabus) — defaults to the catalog's default model, or for
// Ollama the one that fits this machine's RAM (see models.ts).
export async function getGenerationConfig(): Promise<LLMConfig> {
  const s = await getStore();
  const base = await getLLMProvider();
  const stored = resolveStoredModel(base.provider, "generation", await getModelPick(s, "generation", base.provider));
  const model = stored ?? (base.provider === "ollama"
    ? defaultGenerationModel(base.provider, await systemMemoryBytes(), await installedOllamaModels(base.ollamaUrl))
    : defaultGenerationModel(base.provider));
  // Course building needs DEFAULT_CONTEXT_TOKENS (see getOllamaNumCtx), so a 2k or 4k cap chosen in
  // Settings lowers chat but not this. At the default cap the size is the same, so one runner.
  const cfg = await withOllamaNumCtx({ ...base, model });
  if (cfg.provider === "ollama") cfg.contextTokens = Math.min((await detectModelProfile(cfg)).contextTokens, Math.max(cfg.contextTokens!, DEFAULT_CONTEXT_TOKENS));
  return cfg;
}

// The content review's model for generated lessons or questions, or null for no review
// (content-review.ts resolveReviewConfig). `gen` is the generation config the content is made with.
// A "<provider>:<model>" value reviews on another provider with the key saved for it here.
export async function getReviewConfig(gen: LLMConfig, kind: ReviewKind): Promise<LLMConfig | null> {
  const s = await getStore();
  const tier = gen.modelTier ?? await detectModelTier(gen);
  const creds: ProviderCredentials = {
    ollama: { ollamaUrl: (await s.get<string>(STORE_KEYS.ollamaUrl)) ?? "http://127.0.0.1:11434" },
    openai: { apiKey: (await s.get<string>(apiKeyStoreKey("openai")))?.trim() || undefined },
    anthropic: { apiKey: (await s.get<string>(apiKeyStoreKey("anthropic")))?.trim() || undefined },
  };
  const review = resolveReviewConfig(await s.get<string>(STORE_KEYS.reviewModel), gen, tier,
    parseNoticesSeen(await s.get<unknown>(STORE_KEYS.cloudNoticesSeen)), kind, creds);
  // A local reviewer on another provider gets the same num_ctx every Ollama call sends.
  return review && review.provider === "ollama" && review.contextTokens === undefined ? withOllamaNumCtx(review) : review;
}

// A lesson's model and its Checking model: for writing a lesson, and its Raise hand help (raise-hand.ts).
export async function getLessonConfigs(): Promise<{ config: LLMConfig; review: LLMConfig | null }> {
  const config = await getGenerationConfig();
  return { config, review: await getReviewConfig(config, "lesson") };
}

// What "About the lessons" (ai-notice.ts lessonsNote, views/settings/LessonsNote.tsx) is chosen from: the
// lesson's models as the Lessons tab writes with them, which cloud providers have a key saved here, and the
// one-time cloud notices confirmed here (the local-writer nudge needs both for the same provider).
export async function getLessonsNoteInput(): Promise<LessonsNoteInput> {
  const s = await getStore();
  const { config, review } = await getLessonConfigs();
  const keySaved = async (p: "openai" | "anthropic") => Boolean((await s.get<string>(apiKeyStoreKey(p)))?.trim());
  return {
    courseModel: config,
    lessonChecker: review,
    cloudKeys: { openai: await keySaved("openai"), anthropic: await keySaved("anthropic") },
    noticesSeen: parseNoticesSeen(await s.get<unknown>(STORE_KEYS.cloudNoticesSeen)),
  };
}

// The stored Checking model (review_model), "" when unset. getReviewConfig resolves it.
export async function getReviewModel(): Promise<string> {
  const s = await getStore();
  const v = await s.get<unknown>(STORE_KEYS.reviewModel);
  return typeof v === "string" ? v : "";
}
export async function setReviewModel(value: string): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.reviewModel, value);
  await s.save();
}

// The model for work on data about the learner that lane 1 keeps on this computer: the quiz review
// pool's verify pass (quiz.ts generateQuizQuestions, poolVerifier), grading free-text answers
// (gradeAnswersBatch) and the study plan after a failed test (generateStudyPlan). The generation model
// when it is local; otherwise this machine's default Ollama model when Ollama has it pulled; otherwise
// null, and that pass is skipped, answers code cannot settle are passed leniently, and the plan is the
// one code writes. Never a cloud model.
export async function getLocalVerifyConfig(gen: LLMConfig): Promise<LLMConfig | null> {
  if (isLocalModel(gen)) return gen;
  const s = await getStore();
  const ollamaUrl = (await s.get<string>(STORE_KEYS.ollamaUrl)) ?? "http://127.0.0.1:11434";
  const installed = await installedOllamaModels(ollamaUrl);
  if (!installed || installed.length === 0) return null;
  const model = defaultGenerationModel("ollama", await systemMemoryBytes(), installed);
  if (!installed.some((m) => m.trim().toLowerCase() === model)) return null;
  return withOllamaNumCtx({ provider: "ollama", model, ollamaUrl });
}

// Chat model (tutor chat) — defaults to the chat catalog's recommended fast, cheap model, or for Ollama
// the one that fits this machine's RAM (see models.ts).
export async function getChatConfig(): Promise<LLMConfig> {
  const s = await getStore();
  const base = await getLLMProvider();
  const stored = resolveStoredModel(base.provider, "chat", await getModelPick(s, "chat", base.provider));
  const model = stored ?? (base.provider === "ollama"
    ? defaultChatModel(base.provider, await systemMemoryBytes(), await installedOllamaModels(base.ollamaUrl))
    : defaultChatModel(base.provider));
  return withOllamaNumCtx({ ...base, model });
}

/**
 * The one num_ctx every Ollama call sends: chat turns, course building, quiz grading, course steps,
 * gloss, the notes assistant and the load at app open. Ollama keeps one runner per model and throws
 * it away when a request asks for another num_ctx, so two windows for the same model meant a reload
 * on every switch between chat and course building (88 s cold on a CPU-only 8 GB computer). It is
 * chat's window: the smaller of what the model supports and the user's cap (8192 by default).
 * getGenerationConfig raises a cap below DEFAULT_CONTEXT_TOKENS back to it (when the model supports
 * that much), so a lower cap costs a reload between chat and course building but leaves course
 * building working. Course building fits in 8192 with realistic answers: its largest
 * request measured 948 prompt + 2,122 answer tokens (the outline, assuming 160 characters per item
 * and 6 domains), 5,267 on a second repair attempt. That is not a guarantee: the outline schema's
 * five string arrays have no maxLength and domains has no maxItems, and at 300 characters per item
 * a third attempt needs about 8.4k.
 */
export async function getOllamaNumCtx(config: LLMConfig): Promise<number> {
  const profile = await detectModelProfile(config);
  return Math.min(profile.contextTokens, await getMaxContextTokens());
}

// Cloud providers size their own windows; the cap is an Ollama memory knob.
async function withOllamaNumCtx(config: LLMConfig): Promise<LLMConfig> {
  return config.provider === "ollama" ? { ...config, contextTokens: await getOllamaNumCtx(config) } : config;
}

/** A chat turn's config and the model profile it came from (tier, tools). On Ollama the window is
 *  getOllamaNumCtx; on a cloud provider it is the provider's own window. */
export async function getChatTurnConfig(): Promise<{ config: LLMConfig & { contextTokens: number }; profile: ModelProfile }> {
  const base = await getChatConfig();
  const profile = await detectModelProfile(base);
  return { config: { ...base, modelTier: profile.tier, contextTokens: base.contextTokens ?? profile.contextTokens }, profile };
}

// Backward-compat: used by quiz generation (use generation config)
export async function getLLMConfig(): Promise<LLMConfig> {
  return getGenerationConfig();
}

// Embedding model (notebook RAG, Phase 3). Local-first and independent of the chat provider so a
// cloud chat user can still embed offline (Anthropic has no embeddings endpoint). Returns an
// LLMConfig whose provider/model ARE the embedding ones — fed straight to llm.ts `embed()`.
export async function getEmbeddingConfig(): Promise<LLMConfig> {
  const s = await getStore();
  const provider = ((await s.get<string>(STORE_KEYS.embeddingProvider)) ?? "ollama") as LLMProvider;
  const model = (await s.get<string>(STORE_KEYS.embeddingModel)) ?? defaultEmbeddingModel(provider);
  const rawKey = await s.get<string>(apiKeyStoreKey(provider));
  const apiKey = rawKey ? rawKey.trim() : undefined;
  const ollamaUrl = (await s.get<string>(STORE_KEYS.ollamaUrl)) ?? "http://127.0.0.1:11434";
  return { provider, model, apiKey, ollamaUrl };
}

export async function setEmbeddingProvider(provider: LLMProvider): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.embeddingProvider, provider);
  await s.save();
}

export async function setEmbeddingModel(model: string): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.embeddingModel, model);
  await s.save();
}

// ── Privacy confirms (privacy.ts, #293) ──
// The cloud choices whose one-time "this sends the learner's chats to <company>" confirm was accepted here,
// and ("checking:<feature>") the Checking model's own confirm, which does not cover the chat.
export async function getCloudNoticesSeen(): Promise<string[]> {
  const s = await getStore();
  return parseNoticesSeen(await s.get<unknown>(STORE_KEYS.cloudNoticesSeen));
}

export async function markCloudNoticeSeen(feature: NoticeMark): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.cloudNoticesSeen, withNoticeSeen(parseNoticesSeen(await s.get<unknown>(STORE_KEYS.cloudNoticesSeen)), feature));
  await s.save();
}

// ── The generation and chat model, one pick per provider (store-keys.ts modelStoreKey) ──
// The getters read only the current provider's own pick and fall back to its default, so a model picked
// on one provider is never sent to another, and a switch back finds its own pick again: Ollama
// qwen3.5:0.8b → Anthropic, pick Claude Sonnet 5.5 → Ollama is qwen3.5:0.8b, and back on Anthropic,
// Sonnet 5.5.

// An install from before per-provider keys has its picks under the old shared keys. Move each to the
// provider it belongs to (store-keys.ts legacyModelKeyMoves) and drop the old key, before any model read
// or write; after the first time this finds nothing and writes nothing.
async function migrateLegacyModelKeys(s: Store): Promise<void> {
  const legacy: Record<string, unknown> = {};
  for (const k of LEGACY_MODEL_STORE_KEYS) {
    const v = await s.get<unknown>(k);
    if (v !== undefined && v !== null) legacy[k] = v;
  }
  if (Object.keys(legacy).length === 0) return;
  for (const [k, v] of legacyModelKeyMoves(legacy)) await s.set(k, v);
  for (const k of Object.keys(legacy)) await s.delete(k);
  await s.save();
}

async function getModelPick(s: Store, role: ModelRole, provider: LLMProvider): Promise<string | undefined> {
  await migrateLegacyModelKeys(s);
  return s.get<string>(modelStoreKey(role, provider));
}

async function setModelPick(role: ModelRole, provider: LLMProvider, model: string): Promise<void> {
  const s = await getStore();
  await migrateLegacyModelKeys(s);
  await s.set(modelStoreKey(role, provider), model);
  await s.save();
}

// A switch writes only the provider: every provider's picks stay stored.
export async function setLLMProvider(provider: LLMProvider): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.provider, provider);
  await s.save();
}

// `provider` is the provider the model was picked on: Settings passes the one selected, and an offline
// model import passes "ollama", whatever provider is selected.
export async function setGenerationModel(model: string, provider: LLMProvider): Promise<void> {
  await setModelPick("generation", provider, model);
}

export async function setChatModel(model: string, provider: LLMProvider): Promise<void> {
  await setModelPick("chat", provider, model);
}

export async function setApiKey(provider: LLMProvider, key: string): Promise<void> {
  const s = await getStore();
  await s.set(apiKeyStoreKey(provider), key.trim());
  await s.save();
}

export async function getApiKey(provider: LLMProvider): Promise<string | null> {
  const s = await getStore();
  const key = await s.get<string>(apiKeyStoreKey(provider));
  return key ? key.trim() : null;
}

export async function setOllamaUrl(url: string): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.ollamaUrl, url);
  await s.save();
}

// Ceiling on the context window the app asks Ollama for (#86). The effective window is
// min(this, the model's own maximum), so raising it above what the model supports does nothing —
// but raising it at all costs RAM, because the KV cache scales with it. That is the whole reason
// this is a user-visible number and not a constant: 8192 is right on a laptop with headroom and
// wrong on a 4GB shared school machine, and only the person at the keyboard knows which they have.
// 32k is deliberately absent: without a memory probe it is an invitation to OOM a shared
// school machine, and nothing in the app can currently tell the user whether it will fit.
export const CONTEXT_TOKEN_CHOICES = [2048, 4096, 8192, 16384] as const;

// Clamp on READ, not only on write. `setMaxContextTokens` is not the only writer — settings-io's
// import path writes any allow-listed key straight through with a raw `store.set`, and this key is
// on that list. An imported file could otherwise pin num_ctx to 1, or to a window no machine can
// allocate, and budgetFor would disagree with what was actually sent.
export async function getMaxContextTokens(): Promise<number> {
  const s = await getStore();
  const v = await s.get<number>(STORE_KEYS.maxContextTokens);
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return DEFAULT_CONTEXT_TOKENS;
  return Math.min(Math.max(MIN_CONTEXT_TOKENS, Math.floor(v)), MAX_CONTEXT_TOKENS);
}

export async function setMaxContextTokens(tokens: number): Promise<void> {
  const s = await getStore();
  const clamped = Math.min(Math.max(MIN_CONTEXT_TOKENS, Math.floor(tokens)), MAX_CONTEXT_TOKENS);
  await s.set(STORE_KEYS.maxContextTokens, clamped);
  await s.save();
}

// Retrieval mode (#90). "always" is the default: the grounding stage runs before the model sees the
// turn, which is what makes a small model ground reliably instead of having to choose to. "off"
// falls back to notebook.search alone — kept so the eval can A/B the two mechanisms on one fixture,
// which is the only way the falsification condition can be tested honestly.
export async function getRetrievalMode(): Promise<RetrievalMode> {
  const s = await getStore();
  const v = await s.get<string>(STORE_KEYS.retrievalMode);
  return v === "off" || v === "auto" || v === "always" ? v : "always";
}

export async function setRetrievalMode(mode: RetrievalMode): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.retrievalMode, mode);
  await s.save();
}

// Onboarding tour (#92). Shown once per learner; "seen" covers both completing and skipping it.
export async function getTourSeen(learnerId: string): Promise<boolean> {
  const s = await getStore();
  return (await s.get<boolean>(learnerStoreKey(STORE_KEYS.tourSeen, learnerId))) ?? false;
}

export async function setTourSeen(learnerId: string, seen: boolean): Promise<void> {
  const s = await getStore();
  await s.set(learnerStoreKey(STORE_KEYS.tourSeen, learnerId), seen);
  await s.save();
}

// Learner Home daily goal (daily-goal.ts). null until the learner has chosen one.
export async function getDailyGoal(learnerId: string): Promise<number | null> {
  const s = await getStore();
  return normalizeGoal(await s.get<unknown>(learnerStoreKey(STORE_KEYS.dailyGoalMinutes, learnerId)));
}

export async function setDailyGoal(learnerId: string, minutes: number): Promise<void> {
  const s = await getStore();
  await s.set(learnerStoreKey(STORE_KEYS.dailyGoalMinutes, learnerId), minutes);
  await s.save();
}

// Today's active minutes for one learner ({ day, minutes }); App ticks it while the session is on
// screen. A record from another day is still returned as-is: daily-goal.ts minutesToday() reads it
// as zero, and tickActiveMinutes() rolls it over.
export async function getActiveMinutes(learnerId: string): Promise<ActiveMinutes | null> {
  const s = await getStore();
  const v = await s.get<ActiveMinutes>(learnerStoreKey(STORE_KEYS.activeMinutes, learnerId));
  return v && typeof v.day === "string" && typeof v.minutes === "number" ? v : null;
}

export async function setActiveMinutes(learnerId: string, rec: ActiveMinutes): Promise<void> {
  const s = await getStore();
  await s.set(learnerStoreKey(STORE_KEYS.activeMinutes, learnerId), rec);
  await s.save();
}

// A K-2 learner's read-aloud choice (grade.ts autoReadAloud). null until they choose.
export async function getReadAloudAuto(learnerId: string): Promise<boolean | null> {
  const s = await getStore();
  const v = await s.get<unknown>(learnerStoreKey(STORE_KEYS.readAloudAuto, learnerId));
  return typeof v === "boolean" ? v : null;
}

export async function setReadAloudAuto(learnerId: string, on: boolean): Promise<void> {
  const s = await getStore();
  await s.set(learnerStoreKey(STORE_KEYS.readAloudAuto, learnerId), on);
  await s.save();
}

// Drop everything the store remembers about one learner (on learner delete).
export async function clearLearnerStore(learnerId: string): Promise<void> {
  const s = await getStore();
  for (const base of LEARNER_SCOPED_KEYS) await s.delete(learnerStoreKey(base, learnerId));
  await s.save();
}

export async function setTavilyApiKey(key: string): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.tavilyApiKey, key.trim());
  await s.save();
}

export async function getTavilyApiKey(): Promise<string | null> {
  const s = await getStore();
  const key = await s.get<string>(STORE_KEYS.tavilyApiKey);
  return key ? key.trim() : null;
}

// ── OpenEdu Library (curated reference, bundled with the app) ──
// On by default — it ships inside the app (public/library/) and works fully offline, no key needed.
// Turning it off hides the library.search tool and the Resources tab entirely.
export async function getLibraryEnabled(): Promise<boolean> {
  const s = await getStore();
  const v = await s.get<boolean>(STORE_KEYS.libraryEnabled);
  return v ?? true;
}

export async function setLibraryEnabled(enabled: boolean): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.libraryEnabled, enabled);
  await s.save();
}

// Optional advanced override of the library base URL — point at a remote static host to fetch a larger/
// updated corpus (must also be allow-listed in capabilities). Empty/unset → library.ts uses the BUNDLED copy.
export async function getLibraryUrl(): Promise<string | null> {
  const s = await getStore();
  const url = await s.get<string>(STORE_KEYS.libraryUrl);
  return url ? url.trim() : null;
}

export async function setLibraryUrl(url: string): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.libraryUrl, url.trim());
  await s.save();
}

// Last-good manifest, persisted so the library survives offline windows / restarts after one sync.
export async function getLibraryManifestCache(): Promise<unknown | null> {
  const s = await getStore();
  return (await s.get(STORE_KEYS.libraryManifestCache)) ?? null;
}

export async function setLibraryManifestCache(manifest: unknown): Promise<void> {
  const s = await getStore();
  await s.set(STORE_KEYS.libraryManifestCache, manifest);
  await s.set(STORE_KEYS.libraryManifestCacheAt, new Date().toISOString());
  await s.save();
}
