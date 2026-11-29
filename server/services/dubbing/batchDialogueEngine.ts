import crypto from "crypto";
import fs from "fs";
import path from "path";
import { GoogleGenAI } from "@google/genai";
import { DUBBING_MODELS_CONFIG } from "../../config/dubbingModels.ts";
import {
  splitTurnsIntoMacroBlocks as sharedSplitTurnsIntoMacroBlocks,
  planDialogueSubBlocks,
  type MacroBlockSplitOptions,
  type SubBlockSplitOptions,
} from "../../../src/utils/dialogueMacroBlocks.ts";
import {
  extractRawPcm24k,
  buildWav24k,
  alignBatchAudioViaTranscribe,
  applyTailFadeOut,
  applyMicroEdgeFades,
  trimSilenceEdgesPcm,
  isFakeDubbingTtsEnabled,
  generateSyntheticTurnPcm,
  generateSyntheticBlockPcm,
  PCM_BYTES_PER_SEC,
  type SlicedTurnClip,
  type FakeTurnAlignmentOverride,
} from "./batchAudioSlicer.ts";
import { normalizeUzbekSpeech } from "../../../src/utils/uzbekNormalizer.ts";
import {
  buildTurnTtsStyle,
  prepareTurnTextForTts,
  getDefaultBaseStyleForGender,
} from "../../../src/utils/dubbingStyle.ts";
import {
  type PronunciationDictionaryEntry,
} from "../../../src/utils/pronunciationDictionary.ts";
import { levelSubBlockClipsLoudness } from "./loudnessLeveler.ts";
import {
  applyMildAtempoPcm,
  countSyllables,
  type TurnSyncStatus,
} from "../verbatimStoryboardService.ts";
import {
  synthesizeDialogueBlockViaKieAi,
  type KieDialogueTurnInput,
} from "../tts/kieTtsAdapter.ts";
import {
  recordGoogleTtsCalls,
  markGoogleTtsQuotaExhaustedToday,
  getTtsQuotaStatus,
} from "../tts/ttsQuotaTracker.ts";

const BLOCK_CACHE_DIR = path.resolve(process.cwd(), "data", "dubbing-block-cache");
export const DUBBING_CACHE_VERSION = "v3";
export const DUBBING_PROMPT_VERSION = "v3";

function ensureBlockCacheDir() {
  if (!fs.existsSync(BLOCK_CACHE_DIR)) {
    fs.mkdirSync(BLOCK_CACHE_DIR, { recursive: true });
  }
}

export type TurnQaStatus = "ok" | "retried" | "failed";

export type SpeakerVoiceType = "prebuilt" | "prompted" | "replicated";

export interface ResolvedBatchSpeaker {
  speakerId: string;
  speakerName: string;
  baseVoice: string;
  voiceId?: string;
  voiceType?: SpeakerVoiceType;
  identityVersion?: string;
  gender?: "male" | "female";
  isCloned: boolean;
  replicatedVoiceConfig?: any;
  baseSpeechStyle: string;
}

export function isStoredVoiceId(voiceId?: string | null): boolean {
  return /^voice_[a-z0-9_-]+$/i.test(String(voiceId || "").trim());
}

export function resolveEffectiveVoiceType(
  sp?: Partial<ResolvedBatchSpeaker> | null
): SpeakerVoiceType {
  if (!sp) return "prebuilt";
  if (sp.voiceType === "prompted" || sp.voiceType === "replicated" || sp.voiceType === "prebuilt") {
    // Even if caller mistakenly marked a voice_... ID as prebuilt, never silently downgrade it
    if (sp.voiceType === "prebuilt" && isStoredVoiceId(sp.voiceId)) {
      return "prompted";
    }
    return sp.voiceType;
  }
  if (sp.replicatedVoiceConfig?.voiceSampleAudio) return "replicated";
  if (isStoredVoiceId(sp.voiceId)) {
    return String(sp.voiceId).trim().toLowerCase() === "voice_17raj9ewke3g"
      ? "replicated"
      : "prompted";
  }
  if (sp.isCloned) return "replicated";
  return "prebuilt";
}

export function isPersistentVoiceSpeaker(
  sp?: Partial<ResolvedBatchSpeaker> | null
): boolean {
  if (!sp) return false;
  const vt = resolveEffectiveVoiceType(sp);
  return vt === "prompted" || vt === "replicated" || isStoredVoiceId(sp.voiceId) || Boolean(sp.isCloned);
}

export interface BatchInputTurn {
  id: string;
  index: number;
  speakerId: string;
  speakerName: string;
  text: string;
  cleanSpeechText: string;
  style: string;
  startSec?: number;
  endSec?: number;
  gapAfterSec?: number;
  nextTurnStartSec?: number;
  emotion?: string;
  intonationRu?: string;
  originalTextRu?: string;
  speakerGender?: "female" | "male";
  sceneTitle?: string;
  inlineTags?: string[];
  forceFastPace?: boolean;
  plannedSubBlockIndex?: number;
  rawTurn: any;
}

export interface BatchSynthesizedTurnResult {
  index: number;
  id: string;
  speakerId: string;
  speakerName: string;
  text: string;
  pcm: Buffer;
  wavBase64: string;
  durationSec: number;
  originalDurationSec: number;
  dubbedDurationSec: number;
  atempoApplied: number;
  rephraseAttempts: number;
  fitStepApplied: string;
  syncStatus: TurnSyncStatus;
  slicingMethod: string;
  generationMode: "mode_a" | "mode_b" | "voice_lock";
  lufsBefore?: number | null;
  lufsAfter?: number | null;
  sentStyle?: string;
  sentText?: string;
  spokenText?: string;
  qa: TurnQaStatus;
  qaReason?: string;
  needsShorten: boolean;
  subBlockIndex: number;
  listenFlag?: boolean;
  listenReasons?: string[];
  acousticMetrics?: {
    f0MedHz: number;
    medianF0Hz: number;
    pitchDeltaSemitones: number;
    lufsBefore: number | null;
    medianLufsBefore: number | null;
    lufsDeltaDb: number;
    mfccDist: number;
    medianMfccDist: number;
    mfccRatio: number;
    outlierCriteriaCount: number;
  };
  endedEarlierBySec?: number;
}

export interface ClipRetranscriptionVerdict {
  turnIndex: number;
  turnId?: string;
  expectedText: string;
  heardText: string;
  wordMatchRatio: number;
  lastTwoWordsOk: boolean;
  complete: boolean;
  syllablesPerSec: number;
  turnRatio: number;
  reasonRu?: string;
}

export interface SubBlockQaEvaluation {
  passed: boolean;
  reasons: string[];
  warnings?: string[];
  perClipReasons?: Record<number, string[]>;
  perClipWarnings?: Record<number, string[]>;
  blockDurationRatio: number;
  transcriptWordRatio?: number;
  transcriptText?: string;
  englishLeakTokens?: string[];
  badClipIndices: number[];
  badMethods: string[];
}

export interface FailedSubBlockSummary {
  subBlockIndex: number;
  startTimecode: string;
  endTimecode: string;
  turnIds: string[];
  reasons: string[];
}

export interface BatchDialogueExecutionResult {
  turns: BatchSynthesizedTurnResult[];
  ttsCallsUsed: number;
  transcribeCallsUsed: number;
  extraTtsCallsUsed: number;
  extraTtsBudget: number;
  ttsWallTimeMs: number;
  alignWallTimeMs: number;
  heardTranscripts: string[];
  provider: "google" | "kie.ai" | "cache" | "fake" | "mixed";
  modeUsed: "mode_a_multispeaker" | "mode_b_per_speaker" | "cache" | "fake";
  blocksTotal: number;
  blocksCompleted: number;
  subBlocksTotal: number;
  subBlocksCompleted: number;
  retriesUsed: number;
  failedSubBlocks: FailedSubBlockSummary[];
  quotaPaused: boolean;
  quotaPauseMessageRu?: string;
  stats: {
    ok: number;
    adjusted: number;
    overflow: number;
    qaOk: number;
    qaRetried: number;
    qaFailed: number;
    needsShorten: number;
  };
  quotaRemaining: number;
  quotaLimit: number;
}

// =========================================================================
// TEST HOOKS (used only in automated tests with DUBBING_FAKE_TTS=1)
// =========================================================================
let simulateDubbingGoogle429 = false;
export function setSimulateDubbingGoogle429ForTesting(val: boolean) {
  simulateDubbingGoogle429 = val;
}

export interface FakeAttemptFault {
  overrideTranscript?: string;
  fakeTurnOverrides?: Array<FakeTurnAlignmentOverride | null | undefined>;
  durationMultiplier?: number;
  perTurnDurationMultipliers?: number[];
  perTurnLeadingNoiseSec?: number[];
  forceMethod?: string;
  omitLastTurnInAudio?: boolean;
  noInterTurnSilence?: boolean;
}

type FakeFaultInjector = (ctx: {
  attempt: number;
  stage: "primary" | "retry" | "split_half" | "mode_b";
  turns: BatchInputTurn[];
  mode: "A" | "B";
}) => FakeAttemptFault | null;

let fakeFaultInjector: FakeFaultInjector | null = null;
export function setFakeDubbingFaultInjectorForTesting(fn: FakeFaultInjector | null) {
  fakeFaultInjector = fn;
}

export interface TtsPayloadObservation {
  channel:
    | "google_mode_a"
    | "kie_mode_a"
    | "google_mode_b"
    | "kie_mode_b"
    | "single_recovery"
    | "google_voice_lock";
  parts: Array<{ text: string; style: string; speaker?: string }>;
  voiceConfig?: any;
  usedMultiSpeaker?: boolean;
  speakerId?: string;
  voiceId?: string;
  voiceType?: SpeakerVoiceType;
  identityVersion?: string;
}

let ttsPayloadObserver: ((payload: TtsPayloadObservation) => void) | null = null;
export function setTtsPayloadObserverForTesting(
  fn: ((payload: TtsPayloadObservation) => void) | null
) {
  ttsPayloadObserver = fn;
}

export function emitTtsPayloadObservation(payload: TtsPayloadObservation): void {
  if (ttsPayloadObserver) {
    ttsPayloadObserver(payload);
  }
}

export interface ValidatedStoredVoiceInfo {
  voiceId: string;
  voiceType: SpeakerVoiceType;
  displayName?: string;
  model?: string;
  expireTime?: string;
  sampleAudioBytes?: Buffer;
  sampleAudioMimeType?: string;
}

type FakeStoredVoiceValidator = (
  voiceId: string,
  sp: ResolvedBatchSpeaker
) => ValidatedStoredVoiceInfo | Promise<ValidatedStoredVoiceInfo>;

let fakeStoredVoiceValidator: FakeStoredVoiceValidator | null = null;
export function setFakeStoredVoiceValidatorForTesting(fn: FakeStoredVoiceValidator | null) {
  fakeStoredVoiceValidator = fn;
}

const validatedStoredVoiceCache = new Map<
  string,
  { expiresAtMs: number; info: ValidatedStoredVoiceInfo }
>();

export function clearValidatedStoredVoiceCache(): void {
  validatedStoredVoiceCache.clear();
}

/**
 * Явная проверка существования и срока действия сохранённого голоса (`voice_...`) через read-only `ai.voices.get(voiceId)`.
 * Если голос не найден или истёк — бросает явную ошибку БЕЗ подмены на Charon/Kore.
 */
export async function validateStoredVoiceBeforeTts(
  ai: GoogleGenAI,
  sp: ResolvedBatchSpeaker,
  options?: { forceFresh?: boolean }
): Promise<ValidatedStoredVoiceInfo | null> {
  const voiceType = resolveEffectiveVoiceType(sp);
  if (voiceType === "prebuilt") return null;

  const voiceId = String(sp.voiceId || "").trim();
  if (!isStoredVoiceId(voiceId)) {
    throw new Error(
      `Некорректный ID сохранённого голоса для спикера «${sp.speakerName}» (voiceType=${voiceType}): получен "${voiceId || "пусто"}". Ожидается voice_... ID без подмены на базовый голос.`
    );
  }

  if (isFakeDubbingTtsEnabled()) {
    if (fakeStoredVoiceValidator) {
      return await fakeStoredVoiceValidator(voiceId, sp);
    }
    return {
      voiceId,
      voiceType,
      displayName: sp.speakerName,
      model: DUBBING_MODELS_CONFIG.ttsDubbingModel,
      expireTime: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      sampleAudioBytes: buildWav24k(generateSyntheticTurnPcm(2.0, sp.gender === "female" ? 235 : 135)),
      sampleAudioMimeType: "audio/wav",
    };
  }

  const now = Date.now();
  if (!options?.forceFresh) {
    const cached = validatedStoredVoiceCache.get(voiceId);
    if (cached && cached.expiresAtMs > now) {
      return cached.info;
    }
  }

  let voiceObj: any;
  try {
    voiceObj = await (ai as any).voices.get(voiceId);
  } catch (err: any) {
    const msg = String(err?.message || err || "Voice lookup failed");
    throw new Error(
      `Сохранённый голос ${voiceId} (${sp.speakerName}, ${voiceType}) недоступен или не найден в Gemini API: ${msg}. Подмена на Charon/Kore запрещена.`
    );
  }

  if (!voiceObj || !voiceObj.id) {
    throw new Error(
      `Сохранённый голос ${voiceId} (${sp.speakerName}) не найден в Gemini API. Подмена на Charon/Kore запрещена.`
    );
  }

  const expireTimeStr = voiceObj.expire_time || voiceObj.expireTime;
  if (expireTimeStr) {
    const expMs = Date.parse(String(expireTimeStr));
    if (Number.isFinite(expMs) && expMs <= now) {
      throw new Error(
        `Срок действия сохранённого голоса ${voiceId} (${sp.speakerName}) истёк (${expireTimeStr}). Подмена на Charon/Kore запрещена.`
      );
    }
  }

  const sampleDataB64 = voiceObj.sample_audio?.data || voiceObj.sampleAudio?.data;
  const sampleMime =
    voiceObj.sample_audio?.mime_type ||
    voiceObj.sample_audio?.mimeType ||
    voiceObj.sampleAudio?.mimeType ||
    "audio/wav";

  const info: ValidatedStoredVoiceInfo = {
    voiceId,
    voiceType:
      voiceObj.type === "prompted" || voiceObj.type === "replicated"
        ? voiceObj.type
        : voiceType,
    displayName: voiceObj.display_name || voiceObj.displayName || sp.speakerName,
    model: voiceObj.model,
    expireTime: expireTimeStr ? String(expireTimeStr) : undefined,
    sampleAudioBytes:
      typeof sampleDataB64 === "string" && sampleDataB64.length > 0
        ? Buffer.from(sampleDataB64, "base64")
        : undefined,
    sampleAudioMimeType: sampleMime,
  };

  validatedStoredVoiceCache.set(voiceId, {
    expiresAtMs: now + 5 * 60 * 1000,
    info,
  });

  return info;
}

function isDubbingKieFallbackEnabled(): boolean {
  return process.env.DUBBING_ENABLE_KIE_FALLBACK === "1";
}

function isQuota429Error(err: any): boolean {
  const status = err?.status || err?.statusCode || err?.code;
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    status === 429 ||
    status === 402 ||
    msg.includes("429") ||
    msg.includes("resource_exhausted") ||
    msg.includes("quota exceeded") ||
    msg.includes("rate limit")
  );
}

function isDailyQuota429Error(err: any): boolean {
  if (!isQuota429Error(err)) return false;
  const msg = String(err?.message || err || "").toLowerCase();
  return /per[\s_-]?day|rpd|daily|requestsperday|generaterequestsperday/.test(msg);
}

function formatRealGeminiTtsError(err: any, model: string): Error {
  const rawMessage = String(err?.message || err || "Unknown Gemini TTS error").trim();
  const status = err?.status || err?.statusCode || err?.code;
  let parsedCode: string | number | undefined = status;
  let parsedStatusText = "";
  let parsedDetails = rawMessage;

  // GoogleGenAI SDK часто оборачивает JSON ответа прямо в err.message
  const jsonStart = rawMessage.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(rawMessage.slice(jsonStart));
      const inner = parsed?.error || parsed;
      if (inner?.code) parsedCode = inner.code;
      if (inner?.status) parsedStatusText = String(inner.status);
      if (inner?.message) parsedDetails = String(inner.message).trim();
    } catch {
      // оставляем rawMessage как есть
    }
  }

  const codePart = [parsedCode, parsedStatusText].filter(Boolean).join(" ");
  const prefix = codePart ? `Gemini TTS (${model}) [${codePart}]` : `Gemini TTS (${model})`;
  const formatted = new Error(`${prefix}: ${parsedDetails}`);
  (formatted as any).status = parsedCode;
  (formatted as any).originalError = err;
  return formatted;
}

// =========================================================================
// STAGE 1: PROMPT SANITIZATION & DENSITY-BASED PACE DIRECTIVES
// =========================================================================

export function stripLegacyPauseArtifacts(text: string): string {
  return String(text || "")
    .replace(/<\s*short\s+pause\s*>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripLegacyStylePauseDirective(style: string): string {
  return String(style || "")
    .replace(/\.?\s*End\s+(?:the\s+sentence\s+)?cleanly\s+with\s+a\s+distinct\s+pause\.?/gi, "")
    .replace(/\.?\s*Say\s+the\s+line\s+exactly\s+once[^.]*\.?/gi, "")
    .replace(/Natural\s+(?:male|female)\s+Uzbek\s+speaker[^.]*\.?/gi, "")
    .replace(/100%\s*authentic[^.]*\.?/gi, "")
    .replace(/\b(?:baritone|feminine|masculine|male|female)\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/^[.,;\s]+|[.,;\s]+$/g, "")
    .trim();
}

export function computeTurnSyllableDensity(
  cleanSpeechText: string,
  startSec?: number,
  endSec?: number
): number {
  const clean = stripLegacyPauseArtifacts(cleanSpeechText);
  const syllables = Math.max(1, countSyllables(clean));
  if (
    typeof startSec === "number" &&
    Number.isFinite(startSec) &&
    typeof endSec === "number" &&
    Number.isFinite(endSec) &&
    endSec > startSec
  ) {
    const windowSec = Math.max(0.5, endSec - startSec);
    return Math.round((syllables / windowSec) * 100) / 100;
  }
  return 4.8;
}

/**
 * Gemini 3.8 TTS style: постоянный базовый стиль спикера + до 2 эмоций из «Подачи».
 * НИКАКИХ указаний темпа ("speaking rapidly", "natural conversational pace", "relaxed pace") —
 * темпом управляет только atempo.
 * На нейтральных репликах строка style полностью одинакова (только базовый стиль спикера).
 */
export function buildCleanTurnStyleForTts(
  turn: Pick<BatchInputTurn, "intonationRu" | "speakerGender" | "speakerId">,
  speakerOrBaseStyle?: ResolvedBatchSpeaker | string | null,
  useDeliveryEmotions: boolean = true
): string {
  const speakerObj =
    speakerOrBaseStyle && typeof speakerOrBaseStyle === "object"
      ? speakerOrBaseStyle
      : undefined;
  const gender = inferSpeakerGender(speakerObj, turn as BatchInputTurn);
  const baseStyle =
    typeof speakerOrBaseStyle === "string"
      ? speakerOrBaseStyle
      : speakerObj?.baseSpeechStyle || getDefaultBaseStyleForGender(gender);

  return buildTurnTtsStyle({
    baseStyle,
    gender,
    intonationRu: turn.intonationRu,
    useDeliveryEmotions,
  }).style;
}

/**
 * Готовит BatchInputTurn к отправке в TTS:
 * - применяет словарь произношения ДО всех остальных текстовых преобразований;
 * - нормализует числа/сокращения и очищает теги;
 * - при наличии `kulib` и запаса >= 0.5 с до следующей реплики добавляет `<laugh>`;
 * - собирает финальный style (базовый стиль + до 2 эмоций из «Подачи», без темпа).
 * Исходное поле `turn.text` (для субтитров/SRT/таблицы/экспорта) НЕ изменяется.
 */
export function prepareBatchTurnForTts(
  turn: BatchInputTurn,
  speaker: ResolvedBatchSpeaker | undefined,
  options: {
    useDeliveryEmotions?: boolean;
    pronunciationDictionary?: ReadonlyArray<Partial<PronunciationDictionaryEntry>> | null;
  } = {}
): BatchInputTurn {
  const useDeliveryEmotions = options.useDeliveryEmotions !== false;
  const windowSec =
    typeof turn.startSec === "number" &&
    typeof turn.endSec === "number" &&
    turn.endSec > turn.startSec
      ? Math.max(0.5, turn.endSec - turn.startSec)
      : 0;

  const rawSourceText = String(turn.text || turn.cleanSpeechText || "").trim();
  const preparedText = prepareTurnTextForTts({
    rawText: rawSourceText,
    pronunciationDictionary: options.pronunciationDictionary,
    intonationRu: turn.intonationRu,
    useDeliveryEmotions,
    windowSec,
    gapAfterSec: turn.gapAfterSec ?? 0,
    decimalStyle: DUBBING_MODELS_CONFIG.decimalPronunciationStyle || "butun",
  });

  const resolvedStyle = buildCleanTurnStyleForTts(
    turn,
    speaker,
    useDeliveryEmotions
  );

  return {
    ...turn,
    cleanSpeechText: preparedText.ttsText,
    style: resolvedStyle,
  };
}

/**
 * Группирует реплики в макро-блоки (общая логика из src/utils/dialogueMacroBlocks.ts).
 */
export function splitTurnsIntoMacroBlocks(
  turns: BatchInputTurn[],
  options: MacroBlockSplitOptions = {}
): BatchInputTurn[][] {
  return sharedSplitTurnsIntoMacroBlocks(turns, {
    targetSize: options.targetSize ?? 22,
    minSize: options.minSize ?? 12,
    maxSize: options.maxSize ?? 25,
    minPauseSec: options.minPauseSec ?? 0.5,
    maxInputTokens: options.maxInputTokens ?? 5800,
  });
}

/**
 * Этап 1: Нарезка на подблоки внутри блоков сцен (<= 8 реплик И <= 40 с суммарной длины окон).
 */
export function splitTurnsIntoDubbingSubBlocks(
  turns: BatchInputTurn[],
  options: SubBlockSplitOptions = {}
): BatchInputTurn[][] {
  return planDialogueSubBlocks(turns, {
    maxTurns: options.maxTurns ?? DUBBING_MODELS_CONFIG.subBlockMaxTurns,
    maxWindowSec: options.maxWindowSec ?? DUBBING_MODELS_CONFIG.subBlockMaxSec,
    macroBlockOptions: options.macroBlockOptions ?? {
      targetSize: 22,
      minSize: 12,
      maxSize: 25,
      minPauseSec: 0.5,
      maxInputTokens: 5800,
    },
  }).map((sb) => sb.turns);
}

/**
 * Прогноз числа вызовов TTS и транскрипции с учётом подблоков и запаса +20% на повторы (Этап 5).
 */
export function estimateDubbingTtsCalls(
  turnCount: number,
  usesClonedVoice: boolean,
  uniqueSpeakersCount: number,
  turns?: Array<{
    startSec?: number;
    endSec?: number;
    sceneTitle?: string;
    speakerId?: string;
    speakerName?: string;
    text?: string;
  }>
): {
  estimatedCalls: number;
  baseTtsCalls: number;
  transcribeCalls: number;
  retryBufferCalls: number;
  blocksCount: number;
  subBlocksCount: number;
  modeLabel: string;
} {
  if (turnCount <= 0) {
    return {
      estimatedCalls: 0,
      baseTtsCalls: 0,
      transcribeCalls: 0,
      retryBufferCalls: 0,
      blocksCount: 0,
      subBlocksCount: 0,
      modeLabel: "mode_a",
    };
  }
  const subBlocksCount =
    Array.isArray(turns) && turns.length > 0
      ? planDialogueSubBlocks(turns, {
          maxTurns: DUBBING_MODELS_CONFIG.subBlockMaxTurns,
          maxWindowSec: DUBBING_MODELS_CONFIG.subBlockMaxSec,
        }).length
      : Math.max(1, Math.ceil(turnCount / 7));
  const isModeA = !usesClonedVoice && uniqueSpeakersCount <= 2;
  const baseTtsCalls = isModeA
    ? subBlocksCount
    : subBlocksCount * Math.max(1, uniqueSpeakersCount);
  const transcribeCalls = subBlocksCount;
  const retryBufferCalls = Math.max(1, Math.ceil(baseTtsCalls * 0.2));
  const estimatedCalls = baseTtsCalls + retryBufferCalls;

  return {
    estimatedCalls,
    baseTtsCalls,
    transcribeCalls,
    retryBufferCalls,
    blocksCount: subBlocksCount,
    subBlocksCount,
    modeLabel: isModeA ? "Mode A (Multi-Speaker)" : "Mode B (Per-Speaker)",
  };
}

// =========================================================================
// CACHE v3 (SUB-BLOCK ONLY: VERSION v3 + BOTH SPEAKERS' VOICES + TEXTS + STYLES)
// =========================================================================

const DISALLOWED_CACHE_METHODS = new Set([
  "vad_dp_soft",
  "proportional_energy_cut",
  "failed",
  "missing_turn",
]);

function inferSpeakerGender(
  sp?: ResolvedBatchSpeaker,
  turn?: BatchInputTurn
): "male" | "female" | undefined {
  if (sp?.gender === "male" || sp?.gender === "female") return sp.gender;
  if (turn?.speakerGender === "male" || turn?.speakerGender === "female") return turn.speakerGender;
  const bv = String(sp?.baseVoice || "").toLowerCase();
  if (bv === "kore" || bv === "aoede" || bv === "zephyr" || bv === "leda") return "female";
  if (bv === "charon" || bv === "fenrir" || bv === "puck" || bv === "achird" || bv === "sadachbia") return "male";
  return undefined;
}

export function computeSubBlockCacheHash(
  subBlockTurns: BatchInputTurn[],
  speakerMap: Map<string, ResolvedBatchSpeaker>,
  mode: "A" | "B",
  useDeliveryEmotions: boolean = true
): string {
  const participatingSpeakerIds = Array.from(
    new Set(subBlockTurns.map((t) => String(t.speakerId || "HOST_1")))
  ).sort();

  const speakersPayload = participatingSpeakerIds.map((spId) => {
    const sp = speakerMap.get(spId);
    const vt = resolveEffectiveVoiceType(sp);
    const isPersistent = vt !== "prebuilt";
    return {
      speakerId: spId,
      voiceType: vt,
      voiceId: isPersistent ? sp?.voiceId || "" : sp?.baseVoice || "Charon",
      identityVersion: sp?.identityVersion || "",
      voice: isPersistent ? sp?.voiceId || "stored" : sp?.baseVoice || "Charon",
      gender: inferSpeakerGender(sp) || "unknown",
    };
  });

  const payload = {
    v: 3,
    cacheVersion: DUBBING_CACHE_VERSION,
    promptVersion: DUBBING_PROMPT_VERSION,
    ttsModel: DUBBING_MODELS_CONFIG.ttsDubbingModel,
    mode,
    speakers: speakersPayload,
    turns: subBlockTurns.map((t) => {
      const sp = speakerMap.get(t.speakerId);
      const vt = resolveEffectiveVoiceType(sp);
      const isPersistent = vt !== "prebuilt";
      return {
        id: t.id,
        speakerId: t.speakerId,
        text: stripLegacyPauseArtifacts(t.cleanSpeechText),
        voiceType: vt,
        voiceId: isPersistent ? sp?.voiceId || "" : sp?.baseVoice || "Charon",
        identityVersion: sp?.identityVersion || "",
        voice: isPersistent ? sp?.voiceId || "stored" : sp?.baseVoice || "Charon",
        style: buildCleanTurnStyleForTts(t, sp, useDeliveryEmotions),
      };
    }),
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
}

interface CachedBlockEntryV3 {
  v: 3;
  cacheVersion: string;
  promptVersion: string;
  qa: TurnQaStatus;
  methods: string[];
  generationModes?: Array<"mode_a" | "mode_b">;
  lufsBefore?: Array<number | null>;
  lufsAfter?: Array<number | null>;
  savedAt: string;
  clips: string[];
}

function loadCachedBlockPcmsV3(
  hash: string,
  expectedCount: number
): {
  pcms: Buffer[];
  methods: string[];
  generationModes: Array<"mode_a" | "mode_b">;
  lufsBefore: Array<number | null>;
  lufsAfter: Array<number | null>;
  qa: TurnQaStatus;
} | null {
  try {
    const metaPath = path.join(BLOCK_CACHE_DIR, `${hash}.json`);
    if (!fs.existsSync(metaPath)) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<CachedBlockEntryV3>;
    // Строго только кэш v3 с пройденной QA и чистой нарезкой
    if (
      meta?.v !== 3 ||
      meta?.cacheVersion !== DUBBING_CACHE_VERSION ||
      meta?.promptVersion !== DUBBING_PROMPT_VERSION
    ) {
      return null;
    }
    if (meta.qa !== "ok" && meta.qa !== "retried") return null;
    if (!Array.isArray(meta.clips) || meta.clips.length !== expectedCount) return null;
    const methods =
      Array.isArray(meta.methods) && meta.methods.length === expectedCount
        ? meta.methods
        : new Array(expectedCount).fill("cache");
    if (methods.some((m) => DISALLOWED_CACHE_METHODS.has(m))) return null;
    const generationModes: Array<"mode_a" | "mode_b"> =
      Array.isArray(meta.generationModes) && meta.generationModes.length === expectedCount
        ? meta.generationModes
        : new Array(expectedCount).fill("mode_a");
    const lufsBefore: Array<number | null> =
      Array.isArray(meta.lufsBefore) && meta.lufsBefore.length === expectedCount
        ? meta.lufsBefore
        : new Array(expectedCount).fill(null);
    const lufsAfter: Array<number | null> =
      Array.isArray(meta.lufsAfter) && meta.lufsAfter.length === expectedCount
        ? meta.lufsAfter
        : new Array(expectedCount).fill(null);
    return {
      pcms: meta.clips.map((b64) => Buffer.from(b64, "base64")),
      methods: methods.map((m) => (m === "cache" ? "cache" : `cache:${m}`)),
      generationModes,
      lufsBefore,
      lufsAfter,
      qa: meta.qa,
    };
  } catch {
    return null;
  }
}

export function canSaveSubBlockToCache(qa: TurnQaStatus, methods: string[]): boolean {
  if (qa !== "ok" && qa !== "retried") return false;
  if (!methods || methods.length === 0) return false;
  return !methods.some((m) => DISALLOWED_CACHE_METHODS.has(m));
}

function saveCachedBlockPcmsV3(
  hash: string,
  pcms: Buffer[],
  methods: string[],
  qa: TurnQaStatus,
  generationModes?: Array<"mode_a" | "mode_b">,
  lufsBefore?: Array<number | null>,
  lufsAfter?: Array<number | null>
): boolean {
  if (!canSaveSubBlockToCache(qa, methods)) return false;
  try {
    ensureBlockCacheDir();
    const metaPath = path.join(BLOCK_CACHE_DIR, `${hash}.json`);
    const entry: CachedBlockEntryV3 = {
      v: 3,
      cacheVersion: DUBBING_CACHE_VERSION,
      promptVersion: DUBBING_PROMPT_VERSION,
      qa,
      methods,
      generationModes,
      lufsBefore,
      lufsAfter,
      savedAt: new Date().toISOString(),
      clips: pcms.map((p) => p.toString("base64")),
    };
    fs.writeFileSync(metaPath, JSON.stringify(entry), "utf8");
    return true;
  } catch {
    return false;
  }
}

// =========================================================================
// STAGE 2: SUB-BLOCK QUALITY ASSURANCE (FREE CHECKS + TRANSCRIBE CHECK)
// =========================================================================

const OBVIOUS_ENGLISH_LEAK_WORDS = new Set([
  "short",
  "pause",
  "pauses",
  "sentence",
  "cleanly",
  "distinct",
  "brisk",
  "dubbing",
  "pace",
  "natural",
  "conversational",
  "relaxed",
  "exactly",
  "once",
  "word",
  "words",
  "line",
  "lines",
  "speak",
  "speaker",
  "style",
  "delivery",
  "voice",
  "fast",
  "slow",
  "inside",
  "after",
  "responding",
  "naturally",
  "opening",
  "dialogue",
  "please",
  "thank",
  "thanks",
  "hello",
  "sorry",
  "because",
  "really",
  "actually",
  "whisper",
  "whispering",
  "silence",
  "break",
  "the",
  "and",
  "with",
  "without",
  "from",
  "that",
  "this",
  "they",
  "their",
  "would",
  "should",
  "could",
]);

export function unifyApostrophes(text: string): string {
  return String(text || "").replace(/[ʻʼ‘’`´′ʹ']/g, "'");
}

/**
 * Нормализация текста перед QA-сравнением:
 * 1. Все варианты апострофов (ʻ ʼ ‘ ’ ` ') -> один (')
 * 2. Цифры -> узбекские слова (normalizeUzbekSpeech)
 * 3. Повторная унификация апострофов и разбиение на токены
 */
export function tokenizeForQa(text: string): string[] {
  const withoutTags = unifyApostrophes(String(text || "").replace(/<[^>]+>/g, " "));
  let normalized = withoutTags;
  try {
    normalized = normalizeUzbekSpeech(withoutTags, {
      decimalStyle: DUBBING_MODELS_CONFIG.decimalPronunciationStyle || "butun",
    });
  } catch {}

  const cleaned = unifyApostrophes(normalized)
    .toLowerCase()
    .replace(/<[^>]+>/g, " ")
    .replace(/[^a-z0-9а-яёўқғҳ'-]+/gi, " ")
    .trim();
  if (!cleaned) return [];
  return cleaned
    .split(/\s+/)
    .map((w) => w.replace(/^['-]+|['-]+$/g, ""))
    .filter(Boolean);
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

function qaTokensMatch(exp: string, act: string): boolean {
  if (!exp || !act) return false;
  if (exp === act) return true;
  const eClean = exp.replace(/['-]/g, "");
  const aClean = act.replace(/['-]/g, "");
  if (eClean === aClean) return true;
  if (eClean.length >= 4 && aClean.length >= 4 && levenshteinDistance(eClean, aClean) <= 1) {
    return true;
  }
  return false;
}

/**
 * Checks whether a re-transcribed clipped segment contains the FULL expected text:
 * - >= 75% of expected words matched
 * - last 2 expected words (or last 1 if single-word turn) present at the end of heard text
 */
export function evaluateClipCompleteness(
  expectedText: string,
  heardText: string
): {
  wordMatchRatio: number;
  lastTwoWordsOk: boolean;
  complete: boolean;
  expectedWords: string[];
  heardWords: string[];
} {
  const expectedWords = tokenizeForQa(expectedText);
  const heardWords = tokenizeForQa(heardText);
  if (expectedWords.length === 0) {
    return {
      wordMatchRatio: 1,
      lastTwoWordsOk: true,
      complete: true,
      expectedWords,
      heardWords,
    };
  }
  if (heardWords.length === 0) {
    return {
      wordMatchRatio: 0,
      lastTwoWordsOk: false,
      complete: false,
      expectedWords,
      heardWords,
    };
  }

  // Multiset word match
  const usedHeard = new Array<boolean>(heardWords.length).fill(false);
  let matchedCount = 0;
  for (const ew of expectedWords) {
    let foundIdx = -1;
    for (let j = 0; j < heardWords.length; j++) {
      if (!usedHeard[j] && qaTokensMatch(ew, heardWords[j])) {
        foundIdx = j;
        break;
      }
    }
    if (foundIdx >= 0) {
      usedHeard[foundIdx] = true;
      matchedCount++;
    }
  }
  const wordMatchRatio = Math.round((matchedCount / expectedWords.length) * 1000) / 1000;

  // Check last 2 expected words near the end of heardWords
  let lastTwoWordsOk = false;
  if (expectedWords.length === 1) {
    lastTwoWordsOk = heardWords.some((hw) => qaTokensMatch(expectedWords[0], hw));
  } else {
    const expPenult = expectedWords[expectedWords.length - 2];
    const expLast = expectedWords[expectedWords.length - 1];
    const tailWindow = heardWords.slice(Math.max(0, heardWords.length - 4));
    let penultIdx = -1;
    for (let j = 0; j < tailWindow.length; j++) {
      if (qaTokensMatch(expPenult, tailWindow[j])) {
        penultIdx = j;
        break;
      }
    }
    if (penultIdx >= 0) {
      for (let j = penultIdx + 1; j < tailWindow.length; j++) {
        if (qaTokensMatch(expLast, tailWindow[j])) {
          lastTwoWordsOk = true;
          break;
        }
      }
    }
    // Also handle fused compound last two tokens (e.g. "bo'lmasa-chi" vs "bo'lmasa chi")
    if (!lastTwoWordsOk && tailWindow.length >= 1) {
      const joinedExpectedTail = `${expPenult}${expLast}`.replace(/['-]/g, "");
      const lastHeardClean = tailWindow[tailWindow.length - 1].replace(/['-]/g, "");
      const joinedLastTwoHeard =
        tailWindow.length >= 2
          ? `${tailWindow[tailWindow.length - 2]}${tailWindow[tailWindow.length - 1]}`.replace(/['-]/g, "")
          : lastHeardClean;
      if (
        qaTokensMatch(joinedExpectedTail, lastHeardClean) ||
        qaTokensMatch(joinedExpectedTail, joinedLastTwoHeard)
      ) {
        lastTwoWordsOk = true;
      }
    }
  }

  return {
    wordMatchRatio,
    lastTwoWordsOk,
    complete: lastTwoWordsOk && wordMatchRatio >= 0.75,
    expectedWords,
    heardWords,
  };
}

/**
 * Полная проверка подблока (нарезка + порепликовая верификация из одного запроса транскрипции):
 * 1. Граница реплики должна быть привязана к паузе-кандидату (>= 120 мс) в пределах ±0.6 с; нет — брак.
 * 2. Проверка длительности:
 *    - реплики до 4 слогов (<= 4): клип строго в [0.3, 1.6] с вместо отношения длительностей;
 *    - остальные реплики: клип / (syllables/4.8) в [0.6, 1.6] (в Voice Lock: < 0.65 или > 7.5 сл/с требуют
 *      повторной расшифровки самого вырезанного клипа — обрезка -> qa="failed" «вероятно обрезано»,
 *      полный текст -> warning «быстрая речь»; длинные > 1.6 в окне -> warning);
 *    - блок целиком: [0.7, 1.35].
 * 3. Проверка каждой реплики по SPOKEN_TEXT и VOICE:
 *    - совпадение слов SPOKEN_TEXT с ожидаемым текстом >= 75% (после унификации апострофов и normalizeUzbekSpeech);
 *    - последнее слово реплики присутствует в её клипе;
 *    - VOICE (male/female) совпадает с полом спикера (если пол у пары разный).
 * 4. Отсутствие перекрытий, ненадёжных методов, "short pause" и английских утечек.
 */
export function evaluateSubBlockQa(params: {
  expectedTurns: BatchInputTurn[];
  slicedClips: Array<{
    pcm: Buffer;
    startMs: number;
    endMs: number;
    durationSec: number;
    method: string;
    spokenText?: string;
    detectedVoice?: "male" | "female" | "unknown";
    boundarySnapped?: boolean;
    boundaryIssue?: string;
  }>;
  transcriptText?: string;
  speakerMap?: Map<string, ResolvedBatchSpeaker>;
  voiceLockMode?: boolean;
  /** Voice Lock Part 2: per-turn re-transcription results for short (<0.65 ratio) / fast (>7.5 syl/s) sliced clips */
  clipRetranscriptionResults?: Map<number, ClipRetranscriptionVerdict>;
}): SubBlockQaEvaluation {
  const {
    expectedTurns,
    slicedClips,
    transcriptText,
    speakerMap,
    voiceLockMode = false,
    clipRetranscriptionResults,
  } = params;
  const reasons: string[] = [];
  const warnings: string[] = [];
  const badClipIndices: number[] = [];
  const badMethods: string[] = [];
  const perClipReasons: Record<number, string[]> = {};
  const perClipWarnings: Record<number, string[]> = {};

  const recordClipFailure = (idx: number, reason: string) => {
    reasons.push(reason);
    if (!badClipIndices.includes(idx)) badClipIndices.push(idx);
    if (!perClipReasons[idx]) perClipReasons[idx] = [];
    if (!perClipReasons[idx].includes(reason)) perClipReasons[idx].push(reason);
  };

  const recordClipWarning = (idx: number, warning: string) => {
    warnings.push(warning);
    if (!perClipWarnings[idx]) perClipWarnings[idx] = [];
    if (!perClipWarnings[idx].includes(warning)) perClipWarnings[idx].push(warning);
  };

  if (slicedClips.length !== expectedTurns.length) {
    reasons.push(`clip_count_mismatch (${slicedClips.length}/${expectedTurns.length})`);
    return {
      passed: false,
      reasons,
      warnings,
      perClipReasons,
      perClipWarnings,
      blockDurationRatio: 0,
      badClipIndices,
      badMethods,
    };
  }

  // Определяем, различается ли пол спикеров в диалоге/подблоке (для проверки VOICE)
  const knownGenders = new Set<"male" | "female">();
  if (speakerMap) {
    for (const sp of speakerMap.values()) {
      const g = inferSpeakerGender(sp);
      if (g) knownGenders.add(g);
    }
  }
  for (const t of expectedTurns) {
    const g = inferSpeakerGender(speakerMap?.get(t.speakerId), t);
    if (g) knownGenders.add(g);
  }
  const hasMixedGenders = knownGenders.has("male" as const) && knownGenders.has("female" as const);

  // 1. Проверка методов нарезки и привязки границ к паузе >= 120 мс в пределах ±0.6 с
  for (let i = 0; i < slicedClips.length; i++) {
    const clip = slicedClips[i];
    const m = clip.method;
    if (DISALLOWED_CACHE_METHODS.has(m)) {
      if (!badMethods.includes(m)) badMethods.push(m);
      if (!badClipIndices.includes(i)) badClipIndices.push(i);
      if (!perClipReasons[i]) perClipReasons[i] = [];
      perClipReasons[i].push(`unreliable_slicing (${m})`);
    }
    if (clip.boundarySnapped === false) {
      recordClipFailure(
        i,
        clip.boundaryIssue || `no_silence_boundary_near_cut (turn ${i})`
      );
    }
  }
  if (badMethods.length > 0) {
    reasons.push(`unreliable_slicing (${badMethods.join(", ")})`);
  }

  // 2. Проверка строгого порядка и отсутствия перекрытий
  for (let i = 0; i < slicedClips.length; i++) {
    const clip = slicedClips[i];
    if (clip.endMs <= clip.startMs) {
      recordClipFailure(i, `invalid_clip_bounds (turn ${i}: ${clip.startMs}..${clip.endMs}ms)`);
    }
    if (i > 0 && clip.startMs < slicedClips[i - 1].endMs - 2) {
      recordClipFailure(
        i,
        `clip_overlap_or_order (turn ${i - 1} ends ${slicedClips[i - 1].endMs}ms > turn ${i} starts ${clip.startMs}ms)`
      );
    }
  }

  // 3. Порепликовая проверка SPOKEN_TEXT (>= 75% слов + последнее слово в клипе) и VOICE (пол)
  // Выполняем ДО проверки длительности, чтобы в Voice Lock точно знать, прошёл ли текст/граница QA.
  const perTurnSpokenParts: string[] = [];
  for (let i = 0; i < expectedTurns.length; i++) {
    const clip = slicedClips[i];
    const turn = expectedTurns[i];

    // 3a. Проверка пола голоса (если пол у пары разный)
    if (hasMixedGenders) {
      const expectedGender = inferSpeakerGender(speakerMap?.get(turn.speakerId), turn);
      if (
        expectedGender &&
        (clip.detectedVoice === "male" || clip.detectedVoice === "female") &&
        clip.detectedVoice !== expectedGender
      ) {
        recordClipFailure(
          i,
          `turn_voice_gender_mismatch (turn ${i}: expected ${expectedGender}, heard ${clip.detectedVoice})`
        );
      }
    }

    // 3b. Порепликовое совпадение текста >= 75% и наличие последнего слова реплики в клипе
    if (typeof clip.spokenText === "string") {
      perTurnSpokenParts.push(clip.spokenText);
      const expTokens = tokenizeForQa(stripLegacyPauseArtifacts(turn.cleanSpeechText));
      const actTokens = tokenizeForQa(clip.spokenText);

      if (expTokens.length > 0) {
        if (actTokens.length === 0) {
          recordClipFailure(i, `turn_text_mismatch (turn ${i}: empty spoken text)`);
        } else {
          const expFreq = new Map<string, number>();
          const actFreq = new Map<string, number>();
          for (const w of expTokens) expFreq.set(w, (expFreq.get(w) || 0) + 1);
          for (const w of actTokens) actFreq.set(w, (actFreq.get(w) || 0) + 1);

          let matched = 0;
          for (const [w, cnt] of expFreq.entries()) {
            matched += Math.min(cnt, actFreq.get(w) || 0);
          }

          const recall = matched / expTokens.length;
          const symmetricOverlap = matched / Math.max(expTokens.length, actTokens.length);
          const overlapScore = Math.min(recall, symmetricOverlap);

          if (overlapScore < 0.75) {
            recordClipFailure(
              i,
              `turn_text_mismatch (turn ${i}: overlap=${Math.round(overlapScore * 100)}% < 75%)`
            );
          }

          // Последнее слово реплики должно присутствовать в её клипе (в хвостовом окне, чтобы ловить обрез/сдвиг хвоста)
          const lastExpectedWord = expTokens[expTokens.length - 1];
          const tailWindow = actTokens.slice(Math.max(0, actTokens.length - 3));
          const hasLastWordInClip =
            expTokens.length <= 3
              ? actTokens.includes(lastExpectedWord)
              : tailWindow.includes(lastExpectedWord);

          if (!hasLastWordInClip) {
            recordClipFailure(
              i,
              `turn_text_mismatch (turn ${i}: missing last word "${lastExpectedWord}")`
            );
          }
        }
      }
    }
  }

  // 4. Проверка длительности подблока и каждой реплики
  // Для реплик <= 4 слогов: допустимый клип 0.3–1.6 с вместо отношения длительностей.
  // Для Voice Lock: доступное время = (endSec - startSec) + gapAfterSec; для эмоциональных / <laugh>
  // реплик добавляем допуск на вокальные вставки, и если клип помещается в доступный timeline без
  // перекрытий и текст/границы верны — syllable-duration ratio считается предупреждением (warning), а не браком.
  let expectedBlockSec = 0;
  let actualBlockSpeechSec = 0;
  let nonShortTurnCount = 0;

  for (let i = 0; i < expectedTurns.length; i++) {
    const turn = expectedTurns[i];
    const cleanText = stripLegacyPauseArtifacts(turn.cleanSpeechText);
    const syl = Math.max(1, countSyllables(cleanText));
    const expectedTurnSec = Math.max(0.35, syl / 4.8);
    const actualTurnSec = Math.max(0, slicedClips[i].pcm.length / PCM_BYTES_PER_SEC);

    // Доступное окно в таймлайне = (endSec - startSec) + gapAfterSec (или до startSec следующей реплики)
    const baseWindowSec =
      typeof turn.startSec === "number" &&
      typeof turn.endSec === "number" &&
      turn.endSec > turn.startSec
        ? turn.endSec - turn.startSec
        : 0;
    const gapSec =
      typeof turn.gapAfterSec === "number" && turn.gapAfterSec > 0 ? turn.gapAfterSec : 0;
    const availableFromNext =
      typeof turn.startSec === "number" &&
      typeof turn.nextTurnStartSec === "number" &&
      turn.nextTurnStartSec > turn.startSec
        ? turn.nextTurnStartSec - turn.startSec
        : 0;
    const availableTimelineSec = Math.max(
      baseWindowSec > 0 ? baseWindowSec + gapSec : 0,
      availableFromNext
    );

    const rawTextForTags = `${turn.text || ""} ${turn.cleanSpeechText || ""}`;
    const styleLower = String(turn.style || "").toLowerCase();
    const deliveryLower = String(turn.intonationRu || "").toLowerCase();
    const hasLaughOrAmused =
      /<\s*laugh\s*>/i.test(rawTextForTags) ||
      styleLower.includes("gently amused") ||
      /\b(?:kulib|hazil|kulgi|смех|смеясь|усмеш)/i.test(deliveryLower);
    const hasOtherVocalBurst =
      /<\s*(?:sigh|breath|cough)\s*>/i.test(rawTextForTags) ||
      (styleLower.length > 0 &&
        /(?:smiling|lightly excited|pleasantly surprised|warmly|softly|slightly concerned|slightly doubtful|slightly curious|pleased|gently reassuring)/i.test(
          styleLower
        ));
    const vocalBurstAllowanceSec = hasLaughOrAmused ? 1.2 : hasOtherVocalBurst ? 0.6 : 0;

    const noCoreClipError = !badClipIndices.includes(i);
    const fitsAvailableTimeline =
      availableTimelineSec > 0 && actualTurnSec <= availableTimelineSec + 0.02;

    const sylPerSec = actualTurnSec > 0 ? Math.round((syl / actualTurnSec) * 100) / 100 : 999;

    if (syl <= 4) {
      const shortMaxSec = voiceLockMode ? 1.6 + vocalBurstAllowanceSec : 1.6;
      const isFastShortSuspect = voiceLockMode && sylPerSec > 7.5;
      let treatedAsFastSpeechWarning = false;

      if (isFastShortSuspect) {
        const verdict = clipRetranscriptionResults?.get(i);
        if (actualTurnSec < 0.25) {
          recordClipFailure(
            i,
            `вероятно обрезано (turn ${i}: ${actualTurnSec.toFixed(2)}s, ${sylPerSec.toFixed(1)} сл/с)`
          );
        } else if (verdict) {
          if (verdict.complete) {
            recordClipWarning(
              i,
              `быстрая речь (turn ${i}: ${actualTurnSec.toFixed(2)}s, ${sylPerSec.toFixed(1)} сл/с, текст полный)`
            );
            treatedAsFastSpeechWarning = true;
          } else {
            recordClipFailure(
              i,
              verdict.reasonRu ||
                `вероятно обрезано (turn ${i}: совпало ${Math.round(verdict.wordMatchRatio * 100)}% слов, последние 2 слова=${verdict.lastTwoWordsOk ? "да" : "нет"})`
            );
          }
        } else {
          recordClipFailure(
            i,
            `вероятно обрезано (turn ${i}: ${actualTurnSec.toFixed(2)}s, ${sylPerSec.toFixed(1)} сл/с > 7.5)`
          );
        }
      } else if (actualTurnSec < 0.3 || actualTurnSec > shortMaxSec) {
        if (
          voiceLockMode &&
          actualTurnSec > shortMaxSec &&
          fitsAvailableTimeline &&
          noCoreClipError
        ) {
          recordClipWarning(
            i,
            `short_turn_duration_warning (turn ${i}: ${actualTurnSec.toFixed(2)}s, avail ${availableTimelineSec.toFixed(2)}s, syl=${syl})`
          );
        } else {
          recordClipFailure(
            i,
            `short_turn_duration (turn ${i}: ${actualTurnSec.toFixed(2)}s outside 0.3–${shortMaxSec.toFixed(1)}s, syl=${syl})`
          );
        }
      }
      expectedBlockSec +=
        treatedAsFastSpeechWarning ||
        (actualTurnSec >= 0.3 && (actualTurnSec <= shortMaxSec || (voiceLockMode && fitsAvailableTimeline)))
          ? actualTurnSec
          : expectedTurnSec;
      actualBlockSpeechSec += actualTurnSec;
    } else {
      nonShortTurnCount += 1;
      const turnRatio = actualTurnSec / expectedTurnSec;
      const expectedWithBurst = expectedTurnSec + vocalBurstAllowanceSec;
      const burstRatio = actualTurnSec / expectedWithBurst;
      let treatedAsTimelineFitWarning = false;

      if (voiceLockMode) {
        const isShortOrFastSuspect = turnRatio < 0.65 || sylPerSec > 7.5;
        if (isShortOrFastSuspect) {
          // Part 2: ratio < 0.65 (and > 7.5 syl/s) is NEVER downgraded to warning just because it fits the timeline.
          // It MUST pass re-transcription on the sliced clip itself; missing last 2 words or <75% words -> qa="failed" «вероятно обрезано».
          if (actualTurnSec < 0.25) {
            recordClipFailure(
              i,
              `вероятно обрезано (turn ${i}: ${actualTurnSec.toFixed(2)}s vs exp ${expectedTurnSec.toFixed(2)}s, ratio=${turnRatio.toFixed(2)})`
            );
          } else {
            const verdict = clipRetranscriptionResults?.get(i);
            if (verdict) {
              if (verdict.complete) {
                recordClipWarning(
                  i,
                  `быстрая речь (turn ${i}: ${actualTurnSec.toFixed(2)}s vs exp ${expectedTurnSec.toFixed(2)}s, ratio=${turnRatio.toFixed(2)}, ${sylPerSec.toFixed(1)} сл/с, текст полный)`
                );
                treatedAsTimelineFitWarning = true;
              } else {
                recordClipFailure(
                  i,
                  verdict.reasonRu ||
                    `вероятно обрезано (turn ${i}: совпало ${Math.round(verdict.wordMatchRatio * 100)}% слов, последние 2 слова=${verdict.lastTwoWordsOk ? "да" : "нет"}, ${actualTurnSec.toFixed(2)}s vs exp ${expectedTurnSec.toFixed(2)}s)`
                );
              }
            } else {
              recordClipFailure(
                i,
                `вероятно обрезано (turn ${i}: ${actualTurnSec.toFixed(2)}s vs exp ${expectedTurnSec.toFixed(2)}s, ratio=${turnRatio.toFixed(2)}, ${sylPerSec.toFixed(1)} сл/с)`
              );
            }
          }
        } else if (turnRatio > 1.6) {
          // Long clips (> 1.6) that fit before next turn remain a warning (unchanged behavior for emotional/laugh lines)
          if (fitsAvailableTimeline && noCoreClipError) {
            recordClipWarning(
              i,
              `clip_duration_ratio_warning (turn ${i}: ${actualTurnSec.toFixed(2)}s vs exp ${expectedTurnSec.toFixed(2)}s, ratio=${turnRatio.toFixed(2)}, avail=${availableTimelineSec.toFixed(2)}s)`
            );
            treatedAsTimelineFitWarning = true;
          } else if (
            vocalBurstAllowanceSec > 0 &&
            burstRatio >= 0.6 &&
            burstRatio <= 1.6 &&
            noCoreClipError &&
            (availableTimelineSec <= 0 || fitsAvailableTimeline)
          ) {
            recordClipWarning(
              i,
              `clip_duration_vocal_burst_warning (turn ${i}: ${actualTurnSec.toFixed(2)}s vs exp+burst ${expectedWithBurst.toFixed(2)}s, ratio=${turnRatio.toFixed(2)})`
            );
            treatedAsTimelineFitWarning = true;
          } else {
            recordClipFailure(
              i,
              `clip_duration_ratio (turn ${i}: ${actualTurnSec.toFixed(2)}s vs exp ${expectedTurnSec.toFixed(2)}s, avail=${availableTimelineSec.toFixed(2)}s, ratio=${turnRatio.toFixed(2)})`
            );
          }
        }
      } else if (turnRatio < 0.6 || turnRatio > 1.6) {
        recordClipFailure(
          i,
          `clip_duration_ratio (turn ${i}: ${actualTurnSec.toFixed(2)}s vs exp ${expectedTurnSec.toFixed(2)}s, ratio=${turnRatio.toFixed(2)})`
        );
      }

      expectedBlockSec += treatedAsTimelineFitWarning ? actualTurnSec : expectedTurnSec;
      actualBlockSpeechSec += actualTurnSec;
    }
  }

  const blockDurationRatio =
    Math.round((actualBlockSpeechSec / Math.max(0.35, expectedBlockSec)) * 100) / 100;
  if (nonShortTurnCount > 0 && (blockDurationRatio < 0.7 || blockDurationRatio > 1.35)) {
    if (voiceLockMode && badClipIndices.length === 0) {
      warnings.push(
        `block_duration_ratio_warning (${actualBlockSpeechSec.toFixed(2)}s vs exp ${expectedBlockSec.toFixed(2)}s, ratio=${blockDurationRatio.toFixed(2)})`
      );
    } else {
      reasons.push(
        `block_duration_ratio (${actualBlockSpeechSec.toFixed(2)}s vs exp ${expectedBlockSec.toFixed(2)}s, ratio=${blockDurationRatio.toFixed(2)})`
      );
    }
  }

  // 5. Общая проверка транскрипции (слова, повторы, пропуски, "short pause" / английский мусор)
  const effectiveTranscript =
    typeof transcriptText === "string"
      ? transcriptText
      : perTurnSpokenParts.length === expectedTurns.length
        ? perTurnSpokenParts.join(" ")
        : undefined;

  let transcriptWordRatio: number | undefined;
  let englishLeakTokens: string[] | undefined;

  if (typeof effectiveTranscript === "string") {
    const expectedJoined = expectedTurns
      .map((t) => stripLegacyPauseArtifacts(t.cleanSpeechText))
      .join(" ");
    const expectedTokens = tokenizeForQa(expectedJoined);
    const actualTokens = tokenizeForQa(effectiveTranscript);

    const expectedTokenSet = new Set(expectedTokens);

    if (expectedTokens.length > 0) {
      if (actualTokens.length === 0) {
        transcriptWordRatio = 0;
        reasons.push("empty_transcript");
      } else {
        transcriptWordRatio = Math.round((actualTokens.length / expectedTokens.length) * 100) / 100;
        if (transcriptWordRatio > 1.2) {
          const expFreq = new Map<string, number>();
          const actFreq = new Map<string, number>();
          for (const w of expectedTokens) expFreq.set(w, (expFreq.get(w) || 0) + 1);
          for (const w of actualTokens) actFreq.set(w, (actFreq.get(w) || 0) + 1);
          let extraWords = 0;
          for (const [w, cnt] of actFreq.entries()) {
            const expCnt = expFreq.get(w) || 0;
            if (cnt > expCnt) extraWords += cnt - expCnt;
          }
          if (extraWords > 0) {
            reasons.push(
              `repetition_detected (words ${actualTokens.length}/${expectedTokens.length}, ratio=${transcriptWordRatio.toFixed(2)})`
            );
          }
        } else if (transcriptWordRatio < 0.8) {
          reasons.push(
            `omission_detected (words ${actualTokens.length}/${expectedTokens.length}, ratio=${transcriptWordRatio.toFixed(2)})`
          );
        }
      }
    }

    // Проверка на "short", "pause" и посторонние английские слова, которых нет в ожидаемом тексте
    const leaked = new Set<string>();
    for (const tok of actualTokens) {
      if (expectedTokenSet.has(tok)) continue;
      if (tok === "short" || tok === "pause" || tok === "pauses") {
        leaked.add(tok);
      } else if (OBVIOUS_ENGLISH_LEAK_WORDS.has(tok)) {
        leaked.add(tok);
      }
    }
    if (leaked.size > 0) {
      englishLeakTokens = Array.from(leaked);
      if (leaked.has("short") || leaked.has("pause") || leaked.has("pauses")) {
        reasons.push(`short_pause_spoken (${englishLeakTokens.join(", ")})`);
      } else {
        reasons.push(`english_leak (${englishLeakTokens.join(", ")})`);
      }
    }
  }

  return {
    passed: reasons.length === 0,
    reasons,
    warnings,
    perClipReasons,
    perClipWarnings,
    blockDurationRatio,
    transcriptWordRatio,
    transcriptText: effectiveTranscript,
    englishLeakTokens,
    badClipIndices,
    badMethods,
  };
}

// =========================================================================
// VOICE CONFIG & SINGLE-TURN RECOVERY
// =========================================================================

export function buildSingleSpeakerVoiceConfig(sp: ResolvedBatchSpeaker): any {
  const voiceType = resolveEffectiveVoiceType(sp);
  const rawVoiceId = String(sp.voiceId || "").trim();

  if (voiceType === "prompted" || voiceType === "replicated" || isStoredVoiceId(rawVoiceId)) {
    if (
      voiceType === "replicated" &&
      sp.replicatedVoiceConfig?.voiceSampleAudio &&
      (sp.replicatedVoiceConfig?.consentAudio || sp.replicatedVoiceConfig?.voiceConsentSignature)
    ) {
      const sampleData =
        typeof sp.replicatedVoiceConfig.voiceSampleAudio === "string"
          ? sp.replicatedVoiceConfig.voiceSampleAudio
          : sp.replicatedVoiceConfig.voiceSampleAudio?.data;
      return {
        replicatedVoiceConfig: {
          mimeType: "audio/wav",
          voiceSampleAudio: sampleData,
          ...(sp.replicatedVoiceConfig.consentAudio
            ? { consentAudio: sp.replicatedVoiceConfig.consentAudio }
            : {}),
          ...(sp.replicatedVoiceConfig.voiceConsentSignature
            ? { voiceConsentSignature: sp.replicatedVoiceConfig.voiceConsentSignature }
            : {}),
        },
      };
    }
    if (isStoredVoiceId(rawVoiceId)) {
      return {
        voice: rawVoiceId,
      };
    }
    throw new Error(
      `Для спикера «${sp.speakerName}» указан voiceType="${voiceType}", но отсутствует валидный voice_... ID ("${rawVoiceId}"). Подмена на Charon/Kore или другой голос запрещена.`
    );
  }

  return {
    prebuiltVoiceConfig: { voiceName: sp.baseVoice || "Charon" },
  };
}

async function synthesizeMissingSingleTurnPcm(
  ai: GoogleGenAI,
  turn: BatchInputTurn,
  speaker: ResolvedBatchSpeaker,
  useDeliveryEmotions: boolean = true
): Promise<{ pcm: Buffer; provider: "google" | "kie.ai" | "fake"; sentStyle: string; sentText: string }> {
  const cleanText = stripLegacyPauseArtifacts(turn.cleanSpeechText);
  const cleanStyle = buildCleanTurnStyleForTts(turn, speaker, useDeliveryEmotions);
  const isPersistent = isPersistentVoiceSpeaker(speaker);
  const voiceConfig = buildSingleSpeakerVoiceConfig(speaker);

  if (ttsPayloadObserver) {
    ttsPayloadObserver({
      channel: "single_recovery",
      parts: [
        {
          text: cleanText,
          style: cleanStyle,
          ...(isPersistent ? {} : { speaker: speaker.baseVoice || "Charon" }),
        },
      ],
      voiceConfig,
      usedMultiSpeaker: false,
      speakerId: speaker.speakerId,
      voiceId: speaker.voiceId,
      voiceType: resolveEffectiveVoiceType(speaker),
      identityVersion: speaker.identityVersion,
    });
  }

  if (isFakeDubbingTtsEnabled()) {
    if (isPersistent) {
      await validateStoredVoiceBeforeTts(ai, speaker);
    }
    const syl = Math.max(1, countSyllables(cleanText));
    return {
      pcm: generateSyntheticTurnPcm(Math.max(0.35, syl / 4.8), 360),
      provider: "fake",
      sentStyle: cleanStyle,
      sentText: cleanText,
    };
  }

  if (isPersistent) {
    await validateStoredVoiceBeforeTts(ai, speaker);
  }

  try {
    if (simulateDubbingGoogle429) {
      const err: any = new Error("429 RESOURCE_EXHAUSTED");
      err.status = 429;
      throw err;
    }

    const resp = await ai.models.generateContent({
      model: DUBBING_MODELS_CONFIG.ttsDubbingModel, // СТРОГО gemini-3.8-flash-tts
      contents: [
        {
          role: "user",
          parts: [
            {
              text: cleanText,
              speechMetadata: {
                ...(isPersistent ? {} : { speaker: speaker.baseVoice || "Charon" }),
                style: cleanStyle,
              },
            } as any,
          ],
        },
      ],
      config: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig },
      },
    });
    recordGoogleTtsCalls(1);

    const b64 = resp.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!b64) throw new Error("Empty audio from single-turn recovery");
    return {
      pcm: trimSilenceEdgesPcm(extractRawPcm24k(Buffer.from(b64, "base64"))),
      provider: "google",
      sentStyle: cleanStyle,
      sentText: cleanText,
    };
  } catch (err: any) {
    if (isQuota429Error(err)) {
      if (isDailyQuota429Error(err)) {
        markGoogleTtsQuotaExhaustedToday();
      }
      if (isDubbingKieFallbackEnabled() && !isPersistent) {
        const kieRes = await synthesizeDialogueBlockViaKieAi([
          {
            speaker: speaker.speakerName,
            voice: speaker.baseVoice || "Charon",
            text: cleanText,
            style: cleanStyle,
          },
        ]);
        return {
          pcm: trimSilenceEdgesPcm(kieRes.pcm),
          provider: "kie.ai",
          sentStyle: cleanStyle,
          sentText: cleanText,
        };
      }
    }
    throw formatRealGeminiTtsError(err, DUBBING_MODELS_CONFIG.ttsDubbingModel);
  }
}

interface AlignedTurnClipWithQa {
  pcm: Buffer;
  startMs: number;
  endMs: number;
  durationSec: number;
  method: string;
  spokenText?: string;
  detectedVoice?: "male" | "female" | "unknown";
  boundarySnapped?: boolean;
  boundaryIssue?: string;
  lufsBefore?: number | null;
  lufsAfter?: number | null;
  sentStyle?: string;
  sentText?: string;
}

/**
 * Нарезка и порепликовая верификация (START, END, SPOKEN_TEXT, VOICE) в ОДНОМ запросе
 * к `gemini-4-hydrogen` (JSON responseSchema) на подблок.
 */
async function sliceBlockAudioIntoTurns(
  ai: GoogleGenAI,
  blockPcm: Buffer,
  turns: BatchInputTurn[],
  speakerMap: Map<string, ResolvedBatchSpeaker>,
  fakeOptions?: {
    fakeTurnOverrides?: Array<FakeTurnAlignmentOverride | null | undefined>;
    fakeWholeTranscriptOverride?: string;
  }
): Promise<{
  clips: AlignedTurnClipWithQa[];
  transcribeCalls: number;
  recoveryTtsCalls: number;
  heardTranscript?: string;
  wallTimeMs: number;
}> {
  const aligned = await alignBatchAudioViaTranscribe(
    ai,
    blockPcm,
    turns.map((t, i) => ({
      index: i,
      speaker: t.speakerName,
      text: stripLegacyPauseArtifacts(t.cleanSpeechText),
      gender: inferSpeakerGender(speakerMap.get(t.speakerId), t),
    })),
    DUBBING_MODELS_CONFIG.audioAlignmentModel,
    {
      silenceMinMs: 120,
      snapToleranceSec: 0.6,
      fakeTurnOverrides: fakeOptions?.fakeTurnOverrides,
      fakeWholeTranscriptOverride: fakeOptions?.fakeWholeTranscriptOverride,
    }
  );

  const transcribeCalls = aligned.usedApiCall ? 1 : 0;
  const clips: AlignedTurnClipWithQa[] = [];
  let cursorMs = 0;

  for (let i = 0; i < turns.length; i++) {
    const clip: SlicedTurnClip | null = aligned.clips[i] || null;
    const alignInfo = aligned.turnAlignments[i];
    if (clip) {
      const sMs = Math.max(cursorMs, clip.startMs);
      const eMs = Math.max(sMs + 100, clip.endMs);
      clips.push({
        pcm: clip.pcm,
        startMs: sMs,
        endMs: eMs,
        durationSec: clip.durationSec,
        method: clip.method,
        spokenText: clip.spokenText,
        detectedVoice: clip.detectedVoice,
        boundarySnapped: clip.boundarySnapped,
        boundaryIssue: clip.boundaryIssue,
      });
      cursorMs = eMs;
    } else {
      // Отсутствующая / не привязанная к паузе реплика — помечаем как брак (missing_turn),
      // чтобы QA отклонил подблок и запустил каскад восстановления без лишнего скрытого single_recovery!
      const fallbackPcm = Buffer.alloc(Math.round(0.35 * PCM_BYTES_PER_SEC), 0);
      const sMs = cursorMs;
      const eMs = sMs + 350;
      const issueDetail =
        i === 0 && aligned.error
          ? `${aligned.error}; ${alignInfo?.boundaryIssue || `missing_turn (${i})`}`
          : alignInfo?.boundaryIssue || `no_silence_boundary_near_cut (turn ${i})`;
      clips.push({
        pcm: fallbackPcm,
        startMs: sMs,
        endMs: eMs,
        durationSec: 0.35,
        method: "missing_turn",
        spokenText: alignInfo?.spokenText ?? "",
        detectedVoice: alignInfo?.voice ?? "unknown",
        boundarySnapped: false,
        boundaryIssue: issueDetail,
      });
      cursorMs = eMs;
    }
  }

  return {
    clips,
    transcribeCalls,
    recoveryTtsCalls: 0,
    heardTranscript: aligned.heardTranscript,
    wallTimeMs: aligned.wallTimeMs,
  };
}

// =========================================================================
// STAGE 4 (PART 1): SINGLE-TURN TIMECODE FIT (1.10x -> 1.15x -> needsShorten)
// =========================================================================

/**
 * Этап 4: Укладка одной реплики в таймкод БЕЗ ОБРЫВА СЛОВ и БЕЗ правки текста:
 * 1. Обычный ffmpeg atempo до 1.10x;
 * 2. Если реплика всё ещё не влезает — точечный atempo до 1.15x ТОЛЬКО для этой реплики;
 * 3. Если и при 1.15x не влезает — ставим needsShorten = true (в UI «нужно сократить») без правки текста;
 * 4. При overflow добавляем плавный fade-out 120 мс.
 */
export async function fitSlicedTurnToTimecode(
  rawPcm: Buffer,
  turn: BatchInputTurn,
  strictTimeWindow: boolean,
  incomingShiftSec: number = 0
): Promise<{
  pcm: Buffer;
  originalDurationSec: number;
  dubbedDurationSec: number;
  atempoApplied: number;
  fitStepApplied: string;
  syncStatus: TurnSyncStatus;
  needsShorten: boolean;
}> {
  const normalMaxAtempo = DUBBING_MODELS_CONFIG.maxAtempoSpeedRatio || 1.1;
  const singleTurnBoostMaxAtempo = 1.15;
  const fadeOutMs = DUBBING_MODELS_CONFIG.overflowFadeOutMs || 120;

  const hasValidWindow =
    strictTimeWindow &&
    typeof turn.startSec === "number" &&
    typeof turn.endSec === "number" &&
    turn.endSec > turn.startSec;

  const windowSec = hasValidWindow
    ? Math.round(Math.max(0.5, turn.endSec! - turn.startSec!) * 100) / 100
    : Math.round((rawPcm.length / PCM_BYTES_PER_SEC) * 100) / 100;
  const gapAfterSec =
    typeof turn.gapAfterSec === "number" && turn.gapAfterSec >= 0 ? turn.gapAfterSec : 0;

  const rawDurationSec = rawPcm.length / PCM_BYTES_PER_SEC;
  if (!hasValidWindow) {
    return {
      pcm: rawPcm,
      originalDurationSec: Math.round(rawDurationSec * 100) / 100,
      dubbedDurationSec: Math.round(rawDurationSec * 100) / 100,
      atempoApplied: 1.0,
      fitStepApplied: "batch_original",
      syncStatus: "ok",
      needsShorten: false,
    };
  }

  // Свободное окно с учётом паузы после реплики, 80 мс чистого зазора и уже накопленного сдвига
  const safeIncomingShift = Math.max(0, Number.isFinite(incomingShiftSec) ? incomingShiftSec : 0);
  const slotAvailableWithGap = Math.max(0.4, windowSec + gapAfterSec - 0.08);
  const effectiveAvailableWithGap = Math.max(0.4, slotAvailableWithGap - safeIncomingShift);

  let pcm = rawPcm;
  let atempoApplied = 1.0;
  let fitStepApplied = "batch_original";
  let syncStatus: TurnSyncStatus = "ok";
  let needsShorten = false;

  if (rawDurationSec <= effectiveAvailableWithGap && safeIncomingShift <= 0.02) {
    if (rawDurationSec <= windowSec + 0.05) {
      return {
        pcm,
        originalDurationSec: windowSec,
        dubbedDurationSec: Math.round(rawDurationSec * 100) / 100,
        atempoApplied: 1.0,
        fitStepApplied: "batch_original",
        syncStatus: "ok",
        needsShorten: false,
      };
    }
    return {
      pcm,
      originalDurationSec: windowSec,
      dubbedDurationSec: Math.round(rawDurationSec * 100) / 100,
      atempoApplied: 1.0,
      fitStepApplied: "used_gap_after",
      syncStatus: "ok",
      needsShorten: false,
    };
  }

  if (rawDurationSec <= effectiveAvailableWithGap) {
    return {
      pcm,
      originalDurationSec: windowSec,
      dubbedDurationSec: Math.round(rawDurationSec * 100) / 100,
      atempoApplied: 1.0,
      fitStepApplied: "drained_shift_in_gap",
      syncStatus: "adjusted",
      needsShorten: false,
    };
  }

  // Шаг 1: Обычное ускорение atempo до 1.10x
  const rawNeeded = rawDurationSec / effectiveAvailableWithGap;
  if (rawNeeded <= normalMaxAtempo) {
    const ratio = Math.min(normalMaxAtempo, rawNeeded);
    if (ratio > 1.008) {
      pcm = await applyMildAtempoPcm(rawPcm, ratio, 24000, normalMaxAtempo);
      atempoApplied = Math.round(ratio * 100) / 100;
      fitStepApplied = `atempo_${atempoApplied}x`;
      syncStatus = "adjusted";
    }
  } else {
    // Шаг 2: Точечное ускорение до 1.15x ТОЛЬКО для этой реплики
    const boostRatio = Math.min(singleTurnBoostMaxAtempo, rawNeeded);
    pcm = await applyMildAtempoPcm(rawPcm, boostRatio, 24000, singleTurnBoostMaxAtempo);
    atempoApplied = Math.round(boostRatio * 100) / 100;
    fitStepApplied = `atempo_boost_${atempoApplied}x`;
    syncStatus = "adjusted";
  }

  const finalDurSec = Math.round((pcm.length / PCM_BYTES_PER_SEC) * 100) / 100;

  // Шаг 3: Если даже после 1.15x реплика не влезает в собственное окно+паузу — помечаем «нужно сократить» (текст НЕ меняем!)
  if (finalDurSec > slotAvailableWithGap + 0.05) {
    needsShorten = true;
    fitStepApplied = `${fitStepApplied}+needs_shorten`;
    if (finalDurSec > effectiveAvailableWithGap + 1.2) {
      pcm = applyTailFadeOut(pcm, fadeOutMs);
      fitStepApplied = `${fitStepApplied}+overflow_fade120ms`;
      syncStatus = "overflow";
    } else {
      syncStatus = "adjusted";
    }
  }

  return {
    pcm,
    originalDurationSec: windowSec,
    dubbedDurationSec: finalDurSec,
    atempoApplied,
    fitStepApplied,
    syncStatus,
    needsShorten,
  };
}

// =========================================================================
// SUB-BLOCK SYNTHESIS & QA ESCALATION ENGINE (STAGE 2)
// =========================================================================

interface SubBlockSynthesisAttemptResult {
  clips: AlignedTurnClipWithQa[];
  qaEval: SubBlockQaEvaluation;
  generationMode: "mode_a" | "mode_b";
  ttsCalls: number;
  transcribeCalls: number;
  ttsWallTimeMs: number;
  alignWallTimeMs: number;
  heardTranscript?: string;
  providers: Array<"google" | "kie.ai" | "fake">;
  quotaPaused?: boolean;
  quotaPauseMessageRu?: string;
}

async function runSingleSubBlockAttempt(
  ai: GoogleGenAI,
  params: {
    subTurns: BatchInputTurn[];
    speakerMap: Map<string, ResolvedBatchSpeaker>;
    uniqueSpeakers: ResolvedBatchSpeaker[];
    forceMode: "A" | "B";
    useDeliveryEmotions: boolean;
    attemptNumber: number;
    stage: "primary" | "retry" | "split_half" | "mode_b";
    startingCompletedBlocks: number;
    blocksCompletedSoFar: number;
    totalProjectBlocks: number;
  }
): Promise<SubBlockSynthesisAttemptResult> {
  const {
    subTurns,
    speakerMap,
    uniqueSpeakers,
    forceMode,
    useDeliveryEmotions,
    attemptNumber,
    stage,
    startingCompletedBlocks,
    blocksCompletedSoFar,
    totalProjectBlocks,
  } = params;

  const providers: Array<"google" | "kie.ai" | "fake"> = [];
  let ttsCalls = 0;
  let transcribeCalls = 0;
  let ttsWallTimeMs = 0;
  let alignWallTimeMs = 0;

  const injectedFault: FakeAttemptFault | null =
    isFakeDubbingTtsEnabled() && fakeFaultInjector
      ? fakeFaultInjector({ attempt: attemptNumber, stage, turns: subTurns, mode: forceMode })
      : null;

  const resolvedSentStyles = subTurns.map((t) =>
    buildCleanTurnStyleForTts(t, speakerMap.get(t.speakerId), useDeliveryEmotions)
  );
  const resolvedSentTexts = subTurns.map((t) => stripLegacyPauseArtifacts(t.cleanSpeechText));

  if (forceMode === "A") {
    const spList = uniqueSpeakers.slice(0, 2);
    if (spList.some((s) => isPersistentVoiceSpeaker(s))) {
      throw new Error(
        "Сохранённые голоса (prompted/replicated voice_...) не могут передаваться в multiSpeakerVoiceConfig (Mode A)."
      );
    }
    const sp1 = spList[0];
    const sp2 =
      spList[1] || {
        ...sp1,
        speakerId: "__ALT__",
        speakerName: "CoHost",
        baseVoice: sp1.baseVoice === "Charon" ? "Kore" : "Charon",
      };
    const tag1 = "SpeakerOne";
    const tag2 = "SpeakerTwo";

    const parts = subTurns.map((t, idx) => {
      const isFirst = t.speakerId === sp1.speakerId;
      const speakerTag = isFirst ? tag1 : tag2;
      return {
        text: resolvedSentTexts[idx],
        speechMetadata: {
          speaker: speakerTag,
          style: resolvedSentStyles[idx],
        },
      };
    });

    if (ttsPayloadObserver) {
      ttsPayloadObserver({
        channel: "google_mode_a",
        usedMultiSpeaker: true,
        parts: parts.map((p) => ({
          text: p.text,
          style: p.speechMetadata.style,
          speaker: p.speechMetadata.speaker,
        })),
      });
    }

    let blockPcm: Buffer;
    const tTtsStart = Date.now();
    if (isFakeDubbingTtsEnabled()) {
      const fakeTurns = (injectedFault?.omitLastTurnInAudio && subTurns.length > 1
        ? subTurns.slice(0, subTurns.length - 1)
        : subTurns
      ).map((t, idx) => {
        const syl = Math.max(1, countSyllables(resolvedSentTexts[idx]));
        const mult =
          injectedFault?.perTurnDurationMultipliers?.[idx] ??
          injectedFault?.durationMultiplier ??
          1.0;
        return {
          syllables: syl,
          speakerKey: t.speakerId,
          overrideDurationSec: Math.max(0.25, (syl / 4.8) * mult),
          leadingNoiseSec: injectedFault?.perTurnLeadingNoiseSec?.[idx] ?? 0,
        };
      });
      blockPcm = generateSyntheticBlockPcm(
        fakeTurns,
        injectedFault?.noInterTurnSilence ? 0 : 0.45
      ).pcm;
      providers.push("fake");
    } else {
      try {
        if (simulateDubbingGoogle429) {
          const err: any = new Error("429 RESOURCE_EXHAUSTED");
          err.status = 429;
          throw err;
        }
        const resp = await ai.models.generateContent({
          model: DUBBING_MODELS_CONFIG.ttsDubbingModel, // СТРОГО gemini-3.8-flash-tts
          contents: [{ role: "user", parts: parts as any }],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              multiSpeakerVoiceConfig: {
                speakerVoiceConfigs: [
                  {
                    speaker: tag1,
                    voiceConfig: { prebuiltVoiceConfig: { voiceName: sp1.baseVoice || "Charon" } },
                  },
                  {
                    speaker: tag2,
                    voiceConfig: { prebuiltVoiceConfig: { voiceName: sp2.baseVoice || "Kore" } },
                  },
                ],
              },
            },
          },
        });
        ttsCalls += 1;
        recordGoogleTtsCalls(1);
        providers.push("google");

        const resParts = resp.candidates?.[0]?.content?.parts || [];
        const audioParts = resParts.filter((p: any) => typeof p?.inlineData?.data === "string");
        if (audioParts.length === 0) {
          throw new Error("Multi-speaker Gemini TTS returned empty audio");
        }
        blockPcm = Buffer.concat(
          audioParts.map((ap: any) => extractRawPcm24k(Buffer.from(ap.inlineData.data, "base64")))
        );
      } catch (err: any) {
        if (isQuota429Error(err)) {
          if (isDailyQuota429Error(err)) {
            markGoogleTtsQuotaExhaustedToday();
          }
          if (isDubbingKieFallbackEnabled()) {
            const kieTurns: KieDialogueTurnInput[] = subTurns.map((t, idx) => {
              const isFirst = t.speakerId === sp1.speakerId;
              return {
                speaker: isFirst ? tag1 : tag2,
                voice: isFirst ? sp1.baseVoice || "Charon" : sp2.baseVoice || "Kore",
                text: resolvedSentTexts[idx],
                style: resolvedSentStyles[idx],
              };
            });
            if (ttsPayloadObserver) {
              ttsPayloadObserver({
                channel: "kie_mode_a",
                parts: kieTurns.map((k) => ({
                  text: k.text,
                  style: k.style || "",
                  speaker: k.speaker,
                })),
              });
            }
            const kieRes = await synthesizeDialogueBlockViaKieAi(kieTurns);
            ttsCalls += 1;
            providers.push("kie.ai");
            blockPcm = kieRes.pcm;
          } else {
            throw formatRealGeminiTtsError(err, DUBBING_MODELS_CONFIG.ttsDubbingModel);
          }
        } else {
          throw formatRealGeminiTtsError(err, DUBBING_MODELS_CONFIG.ttsDubbingModel);
        }
      }
    }
    ttsWallTimeMs += Date.now() - tTtsStart;

    // Ровно ОДИН запрос транскрипции на подблок: одновременно нарезка (по паузам >= 120 мс в ±0.6 с)
    // и порепликовая верификация (SPOKEN_TEXT + VOICE)
    const sliced = await sliceBlockAudioIntoTurns(ai, blockPcm, subTurns, speakerMap, {
      fakeTurnOverrides: injectedFault?.fakeTurnOverrides,
      fakeWholeTranscriptOverride: injectedFault?.overrideTranscript,
    });
    transcribeCalls += sliced.transcribeCalls;
    ttsCalls += sliced.recoveryTtsCalls;
    alignWallTimeMs += sliced.wallTimeMs;

    const rawClips = sliced.clips.map((c) =>
      injectedFault?.forceMethod ? { ...c, method: injectedFault.forceMethod } : c
    );

    // Пункт 4: Выравнивание громкости BS.1770 (-18 LUFS / -21 LUFS для quietly, лимитер <= -1 dBFS)
    // СРАЗУ после нарезки суб-блока на клипы — ДО записи в кэш и ДО отправки в браузер!
    const leveled = levelSubBlockClipsLoudness(
      rawClips.map((c, idx) => ({
        pcm: c.pcm,
        speaker: subTurns[idx]?.speakerId || "HOST_1",
        style: resolvedSentStyles[idx],
      }))
    );

    const clips: AlignedTurnClipWithQa[] = rawClips.map((c, idx) => ({
      ...c,
      pcm: leveled[idx]?.pcm ?? c.pcm,
      lufsBefore: leveled[idx]?.lufsBefore ?? null,
      lufsAfter: leveled[idx]?.lufsAfter ?? null,
      sentStyle: resolvedSentStyles[idx],
      sentText: resolvedSentTexts[idx],
    }));

    const qaEval = evaluateSubBlockQa({
      expectedTurns: subTurns,
      slicedClips: clips,
      transcriptText:
        injectedFault?.overrideTranscript !== undefined
          ? injectedFault.overrideTranscript
          : sliced.heardTranscript,
      speakerMap,
    });

    return {
      clips,
      qaEval,
      generationMode: "mode_a",
      ttsCalls,
      transcribeCalls,
      ttsWallTimeMs,
      alignWallTimeMs,
      heardTranscript: sliced.heardTranscript,
      providers,
    };
  }

  // =========================================================================
  // MODE B: 1 вызов TTS на каждого спикера в подблоке + 1 общий запрос транскрипции на подблок
  // =========================================================================
  const perSpeakerIndices = new Map<string, number[]>();
  subTurns.forEach((t, localIdx) => {
    const list = perSpeakerIndices.get(t.speakerId) || [];
    list.push(localIdx);
    perSpeakerIndices.set(t.speakerId, list);
  });

  const qaPcmParts: Buffer[] = [];
  const qaExpectedOrder: BatchInputTurn[] = [];
  const qaOrigIndices: number[] = [];
  const silenceGap400ms = Buffer.alloc(Math.round(0.4 * PCM_BYTES_PER_SEC), 0);

  for (const [spId, localIndices] of perSpeakerIndices.entries()) {
    const sp = speakerMap.get(spId)!;
    const spTurns = localIndices.map((idx) => subTurns[idx]);
    const isPersistent = isPersistentVoiceSpeaker(sp);
    const singleVoiceConfig = buildSingleSpeakerVoiceConfig(sp);

    const parts = localIndices.map((origIdx) => ({
      text: resolvedSentTexts[origIdx],
      speechMetadata: {
        ...(isPersistent ? {} : { speaker: sp.baseVoice || "Charon" }),
        style: resolvedSentStyles[origIdx],
      },
    }));

    if (isPersistent) {
      await validateStoredVoiceBeforeTts(ai, sp);
    }

    if (ttsPayloadObserver) {
      ttsPayloadObserver({
        channel: "google_mode_b",
        voiceConfig: singleVoiceConfig,
        usedMultiSpeaker: false,
        speakerId: sp.speakerId,
        voiceId: sp.voiceId,
        voiceType: resolveEffectiveVoiceType(sp),
        identityVersion: sp.identityVersion,
        parts: parts.map((p) => ({
          text: p.text,
          style: p.speechMetadata.style,
          ...(isPersistent ? {} : { speaker: sp.speakerName }),
        })),
      });
    }

    let spBlockPcm: Buffer;
    const tTtsStart = Date.now();
    if (isFakeDubbingTtsEnabled()) {
      const fakeTurns = spTurns.map((t, j) => {
        const origLocalIdx = localIndices[j];
        const syl = Math.max(1, countSyllables(resolvedSentTexts[origLocalIdx]));
        const mult =
          injectedFault?.perTurnDurationMultipliers?.[origLocalIdx] ??
          injectedFault?.durationMultiplier ??
          1.0;
        return {
          syllables: syl,
          speakerKey: t.speakerId,
          overrideDurationSec: Math.max(0.25, (syl / 4.8) * mult),
          leadingNoiseSec: injectedFault?.perTurnLeadingNoiseSec?.[origLocalIdx] ?? 0,
        };
      });
      spBlockPcm = generateSyntheticBlockPcm(
        fakeTurns,
        injectedFault?.noInterTurnSilence ? 0 : 0.45
      ).pcm;
      providers.push("fake");
    } else {
      try {
        if (simulateDubbingGoogle429) {
          const err: any = new Error("429 RESOURCE_EXHAUSTED");
          err.status = 429;
          throw err;
        }
        const resp = await ai.models.generateContent({
          model: DUBBING_MODELS_CONFIG.ttsDubbingModel, // СТРОГО gemini-3.8-flash-tts
          contents: [{ role: "user", parts: parts as any }],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: singleVoiceConfig,
            },
          },
        });
        ttsCalls += 1;
        recordGoogleTtsCalls(1);
        providers.push("google");

        const resParts = resp.candidates?.[0]?.content?.parts || [];
        const audioParts = resParts.filter((p: any) => typeof p?.inlineData?.data === "string");
        if (audioParts.length === 0) {
          throw new Error(`Per-speaker Gemini TTS returned empty audio for ${sp.speakerName}`);
        }
        spBlockPcm = Buffer.concat(
          audioParts.map((ap: any) => extractRawPcm24k(Buffer.from(ap.inlineData.data, "base64")))
        );
      } catch (err: any) {
        if (isQuota429Error(err)) {
          const isDaily = isDailyQuota429Error(err);
          if (isDaily) {
            markGoogleTtsQuotaExhaustedToday();
          }
          if (isPersistent && isDaily) {
            const doneTotal = startingCompletedBlocks + blocksCompletedSoFar;
            return {
              clips: [],
              qaEval: {
                passed: false,
                reasons: ["quota_paused_clone"],
                blockDurationRatio: 0,
                badClipIndices: [],
                badMethods: [],
              },
              generationMode: "mode_b",
              ttsCalls,
              transcribeCalls,
              ttsWallTimeMs: ttsWallTimeMs + (Date.now() - tTtsStart),
              alignWallTimeMs,
              providers,
              quotaPaused: true,
              quotaPauseMessageRu: `Дневной лимит исчерпан. Готово ${doneTotal} из ${totalProjectBlocks} подблоков, продолжим после 13:00 по Ташкенту`,
            };
          }
          if (isDubbingKieFallbackEnabled() && !isPersistent) {
            const kieTurns: KieDialogueTurnInput[] = localIndices.map((origIdx) => ({
              speaker: sp.speakerName,
              voice: sp.baseVoice || "Charon",
              text: resolvedSentTexts[origIdx],
              style: resolvedSentStyles[origIdx],
            }));
            if (ttsPayloadObserver) {
              ttsPayloadObserver({
                channel: "kie_mode_b",
                parts: kieTurns.map((k) => ({
                  text: k.text,
                  style: k.style || "",
                  speaker: k.speaker,
                })),
              });
            }
            const kieRes = await synthesizeDialogueBlockViaKieAi(kieTurns);
            ttsCalls += 1;
            providers.push("kie.ai");
            spBlockPcm = kieRes.pcm;
          } else {
            throw formatRealGeminiTtsError(err, DUBBING_MODELS_CONFIG.ttsDubbingModel);
          }
        } else {
          throw formatRealGeminiTtsError(err, DUBBING_MODELS_CONFIG.ttsDubbingModel);
        }
      }
    }
    ttsWallTimeMs += Date.now() - tTtsStart;

    if (qaPcmParts.length > 0) qaPcmParts.push(silenceGap400ms);
    qaPcmParts.push(spBlockPcm);
    qaExpectedOrder.push(...spTurns);
    qaOrigIndices.push(...localIndices);
  }

  // Один общий запрос выравнивания и QA-транскрипции на весь подблок Mode B
  const reorderedFakeOverrides = injectedFault?.fakeTurnOverrides
    ? qaOrigIndices.map((origIdx) => injectedFault.fakeTurnOverrides?.[origIdx])
    : undefined;

  const combinedAligned = await sliceBlockAudioIntoTurns(
    ai,
    Buffer.concat(qaPcmParts),
    qaExpectedOrder,
    speakerMap,
    {
      fakeTurnOverrides: reorderedFakeOverrides,
      fakeWholeTranscriptOverride: injectedFault?.overrideTranscript,
    }
  );
  transcribeCalls += combinedAligned.transcribeCalls;
  ttsCalls += combinedAligned.recoveryTtsCalls;
  alignWallTimeMs += combinedAligned.wallTimeMs;

  const assembledClips = new Array<AlignedTurnClipWithQa>(subTurns.length);
  qaOrigIndices.forEach((origLocalIdx, k) => {
    const c = combinedAligned.clips[k];
    assembledClips[origLocalIdx] = injectedFault?.forceMethod
      ? { ...c, method: injectedFault.forceMethod }
      : c;
  });

  // Выравнивание громкости BS.1770 сразу после нарезки в Mode B
  const leveled = levelSubBlockClipsLoudness(
    assembledClips.map((c, idx) => ({
      pcm: c.pcm,
      speaker: subTurns[idx]?.speakerId || "HOST_1",
      style: resolvedSentStyles[idx],
    }))
  );

  // Нормализуем монотонные startMs/endMs в порядке сценария
  let runningMs = 0;
  const orderedClips: AlignedTurnClipWithQa[] = assembledClips.map((c, idx) => {
    const pcm = leveled[idx]?.pcm ?? c.pcm;
    const durMs = Math.max(100, Math.round((pcm.length / PCM_BYTES_PER_SEC) * 1000));
    const out: AlignedTurnClipWithQa = {
      ...c,
      pcm,
      lufsBefore: leveled[idx]?.lufsBefore ?? null,
      lufsAfter: leveled[idx]?.lufsAfter ?? null,
      sentStyle: resolvedSentStyles[idx],
      sentText: resolvedSentTexts[idx],
      startMs: runningMs,
      endMs: runningMs + durMs,
    };
    runningMs += durMs + 50;
    return out;
  });

  const qaEval = evaluateSubBlockQa({
    expectedTurns: subTurns,
    slicedClips: orderedClips,
    transcriptText:
      injectedFault?.overrideTranscript !== undefined
        ? injectedFault.overrideTranscript
        : combinedAligned.heardTranscript,
    speakerMap,
  });

  return {
    clips: orderedClips,
    qaEval,
    generationMode: "mode_b",
    ttsCalls,
    transcribeCalls,
    ttsWallTimeMs,
    alignWallTimeMs,
    heardTranscript: combinedAligned.heardTranscript,
    providers,
  };
}

function chooseSmartHalfSplitIndex(turns: BatchInputTurn[]): number {
  const n = turns.length;
  const mid = Math.ceil(n / 2);
  if (n <= 2) return 1;
  // Избегаем разреза сразу после вопроса ("?") если соседний индекс чище
  const candidates = [mid, mid - 1, mid + 1].filter((c) => c >= 1 && c < n);
  let best = mid;
  let bestScore = -Infinity;
  for (const c of candidates) {
    const prevText = String(turns[c - 1]?.text || turns[c - 1]?.cleanSpeechText || "").trim();
    const isQ = /\?[\s"'»”’)]*$/.test(prevText);
    const spChange = turns[c - 1]?.speakerId !== turns[c]?.speakerId;
    const score = (spChange ? 20 : 0) - (isQ ? 50 : 0) - Math.abs(c - mid) * 3;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

interface ResolvedSubBlockOutput {
  pcms: Buffer[];
  methods: string[];
  generationModes: Array<"mode_a" | "mode_b">;
  lufsBefore: Array<number | null>;
  lufsAfter: Array<number | null>;
  sentStyles: string[];
  sentTexts: string[];
  spokenTexts: Array<string | undefined>;
  qas: TurnQaStatus[];
  qaReasons: Array<string | undefined>;
  ttsCalls: number;
  transcribeCalls: number;
  ttsWallTimeMs: number;
  alignWallTimeMs: number;
  heardTranscripts: string[];
  retriesUsed: number;
  providers: Array<"google" | "kie.ai" | "cache" | "fake">;
  quotaPaused?: boolean;
  quotaPauseMessageRu?: string;
}

interface RetryBudgetTracker {
  extraTtsUsed: number;
  extraTtsLimit: number;
}

function estimateAttemptTtsCost(turns: BatchInputTurn[], mode: "A" | "B"): number {
  if (mode === "A") return 1;
  const spCount = new Set(turns.map((t) => t.speakerId)).size;
  return Math.max(1, spCount);
}

/**
 * Синтез одного подблока с кэшем v3, порепликовым QA и каскадом восстановления
 * в рамках жёсткого лимита лишних вызовов TTS (<= 25% от числа подблоков):
 * 1. Кэш v3 (если !bypassCache);
 * 2. Попытка 1 (Mode A или Mode B);
 * 3. При провале QA -> если бюджет позволяет: Попытка 2 (повтор), Попытка 3 (деление пополам), Попытка 4 (Mode B);
 * 4. При исчерпании лимита переделок или провале -> сразу qa="failed" с явной причиной, в кэш НЕ писать!
 */
async function executeSubBlockWithQaAndEscalation(
  ai: GoogleGenAI,
  params: {
    subTurns: BatchInputTurn[];
    speakerMap: Map<string, ResolvedBatchSpeaker>;
    uniqueSpeakers: ResolvedBatchSpeaker[];
    canUseModeA: boolean;
    useDeliveryEmotions: boolean;
    bypassCache: boolean;
    startingCompletedBlocks: number;
    blocksCompletedSoFar: number;
    totalProjectBlocks: number;
    retryBudget: RetryBudgetTracker;
  }
): Promise<ResolvedSubBlockOutput> {
  const {
    subTurns,
    speakerMap,
    uniqueSpeakers,
    canUseModeA,
    useDeliveryEmotions,
    bypassCache,
    startingCompletedBlocks,
    blocksCompletedSoFar,
    totalProjectBlocks,
    retryBudget,
  } = params;

  const primaryMode: "A" | "B" = canUseModeA ? "A" : "B";
  const cacheHash = computeSubBlockCacheHash(
    subTurns,
    speakerMap,
    primaryMode,
    useDeliveryEmotions
  );
  const resolvedSentStyles = subTurns.map((t) =>
    buildCleanTurnStyleForTts(t, speakerMap.get(t.speakerId), useDeliveryEmotions)
  );
  const resolvedSentTexts = subTurns.map((t) => stripLegacyPauseArtifacts(t.cleanSpeechText));

  if (!bypassCache) {
    const cached = loadCachedBlockPcmsV3(cacheHash, subTurns.length);
    if (cached) {
      return {
        pcms: cached.pcms,
        methods: cached.methods,
        generationModes: cached.generationModes,
        lufsBefore: cached.lufsBefore,
        lufsAfter: cached.lufsAfter,
        sentStyles: resolvedSentStyles,
        sentTexts: resolvedSentTexts,
        spokenTexts: subTurns.map(() => undefined),
        qas: subTurns.map(() => cached.qa),
        qaReasons: subTurns.map(() => undefined),
        ttsCalls: 0,
        transcribeCalls: 0,
        ttsWallTimeMs: 0,
        alignWallTimeMs: 0,
        heardTranscripts: [],
        retriesUsed: 0,
        providers: ["cache"],
      };
    }
  }

  let totalTts = 0;
  let totalTranscribe = 0;
  let totalTtsWallMs = 0;
  let totalAlignWallMs = 0;
  const heardTranscripts: string[] = [];
  let retriesUsed = 0;
  const providers: Array<"google" | "kie.ai" | "cache" | "fake"> = [];
  let attemptCounter = 0;

  const accumulate = (res: SubBlockSynthesisAttemptResult) => {
    totalTts += res.ttsCalls;
    totalTranscribe += res.transcribeCalls;
    totalTtsWallMs += res.ttsWallTimeMs;
    totalAlignWallMs += res.alignWallTimeMs;
    if (res.heardTranscript) heardTranscripts.push(res.heardTranscript);
    providers.push(...res.providers);
  };

  const canSpendExtraTts = (neededCalls: number): boolean => {
    return retryBudget.extraTtsUsed + neededCalls <= retryBudget.extraTtsLimit;
  };
  const consumeExtraTts = (spentCalls: number) => {
    retryBudget.extraTtsUsed += spentCalls;
  };

  const buildQuotaPausedReturn = (msg?: string): ResolvedSubBlockOutput => ({
    pcms: [],
    methods: [],
    generationModes: [],
    lufsBefore: [],
    lufsAfter: [],
    sentStyles: [],
    sentTexts: [],
    spokenTexts: [],
    qas: [],
    qaReasons: [],
    ttsCalls: totalTts,
    transcribeCalls: totalTranscribe,
    ttsWallTimeMs: totalTtsWallMs,
    alignWallTimeMs: totalAlignWallMs,
    heardTranscripts,
    retriesUsed,
    providers,
    quotaPaused: true,
    quotaPauseMessageRu: msg,
  });

  // --- ПОПЫТКА 1: Основная (не тратит лимит переделок) ---
  attemptCounter += 1;
  const attempt1 = await runSingleSubBlockAttempt(ai, {
    subTurns,
    speakerMap,
    uniqueSpeakers,
    forceMode: primaryMode,
    useDeliveryEmotions,
    attemptNumber: attemptCounter,
    stage: "primary",
    startingCompletedBlocks,
    blocksCompletedSoFar,
    totalProjectBlocks,
  });
  accumulate(attempt1);
  if (attempt1.quotaPaused) {
    return buildQuotaPausedReturn(attempt1.quotaPauseMessageRu);
  }

  if (attempt1.qaEval.passed) {
    const pcms = attempt1.clips.map((c) => c.pcm);
    const methods = attempt1.clips.map((c) => c.method);
    const generationModes = subTurns.map(() => attempt1.generationMode);
    const lufsBefore = attempt1.clips.map((c) => c.lufsBefore ?? null);
    const lufsAfter = attempt1.clips.map((c) => c.lufsAfter ?? null);
    if (!bypassCache) {
      saveCachedBlockPcmsV3(
        cacheHash,
        pcms,
        methods,
        "ok",
        generationModes,
        lufsBefore,
        lufsAfter
      );
    }
    return {
      pcms,
      methods,
      generationModes,
      lufsBefore,
      lufsAfter,
      sentStyles: attempt1.clips.map((c, idx) => c.sentStyle ?? resolvedSentStyles[idx]),
      sentTexts: attempt1.clips.map((c, idx) => c.sentText ?? resolvedSentTexts[idx]),
      spokenTexts: attempt1.clips.map((c) => c.spokenText),
      qas: subTurns.map(() => "ok"),
      qaReasons: subTurns.map(() => undefined),
      ttsCalls: totalTts,
      transcribeCalls: totalTranscribe,
      ttsWallTimeMs: totalTtsWallMs,
      alignWallTimeMs: totalAlignWallMs,
      heardTranscripts,
      retriesUsed,
      providers,
    };
  }

  const firstFailureSummary = attempt1.qaEval.reasons.join("; ");
  let bestFallbackAttempt = attempt1;
  let budgetExhaustedNote = "";

  // --- ПОПЫТКА 2: Перегенерировать подблок 1 раз (в рамках 25% лимита) ---
  const retryCost = estimateAttemptTtsCost(subTurns, primaryMode);
  if (!canSpendExtraTts(retryCost)) {
    budgetExhaustedNote = `retry_budget_exhausted (${retryBudget.extraTtsUsed}/${retryBudget.extraTtsLimit})`;
  } else {
    consumeExtraTts(retryCost);
    retriesUsed += 1;
    attemptCounter += 1;
    const attempt2 = await runSingleSubBlockAttempt(ai, {
      subTurns,
      speakerMap,
      uniqueSpeakers,
      forceMode: primaryMode,
      useDeliveryEmotions,
      attemptNumber: attemptCounter,
      stage: "retry",
      startingCompletedBlocks,
      blocksCompletedSoFar,
      totalProjectBlocks,
    });
    accumulate(attempt2);
    if (attempt2.quotaPaused) {
      return buildQuotaPausedReturn(attempt2.quotaPauseMessageRu);
    }

    if (attempt2.qaEval.passed) {
      const pcms = attempt2.clips.map((c) => c.pcm);
      const methods = attempt2.clips.map((c) => c.method);
      const generationModes = subTurns.map(() => attempt2.generationMode);
      const lufsBefore = attempt2.clips.map((c) => c.lufsBefore ?? null);
      const lufsAfter = attempt2.clips.map((c) => c.lufsAfter ?? null);
      if (!bypassCache) {
        saveCachedBlockPcmsV3(
          cacheHash,
          pcms,
          methods,
          "retried",
          generationModes,
          lufsBefore,
          lufsAfter
        );
      }
      return {
        pcms,
        methods,
        generationModes,
        lufsBefore,
        lufsAfter,
        sentStyles: attempt2.clips.map((c, idx) => c.sentStyle ?? resolvedSentStyles[idx]),
        sentTexts: attempt2.clips.map((c, idx) => c.sentText ?? resolvedSentTexts[idx]),
        spokenTexts: attempt2.clips.map((c) => c.spokenText),
        qas: subTurns.map(() => "retried"),
        qaReasons: subTurns.map(() => `Исправлено при повторе (${firstFailureSummary})`),
        ttsCalls: totalTts,
        transcribeCalls: totalTranscribe,
        ttsWallTimeMs: totalTtsWallMs,
        alignWallTimeMs: totalAlignWallMs,
        heardTranscripts,
        retriesUsed,
        providers,
      };
    }
    if (attempt2.qaEval.reasons.length <= bestFallbackAttempt.qaEval.reasons.length) {
      bestFallbackAttempt = attempt2;
    }
  }

  // --- ПОПЫТКА 3: Разбить подблок пополам (если >= 2 реплик и хватает лимита) ---
  if (!budgetExhaustedNote && subTurns.length >= 2) {
    const splitIdx = chooseSmartHalfSplitIndex(subTurns);
    const halves = [subTurns.slice(0, splitIdx), subTurns.slice(splitIdx)];
    const splitCost = halves.reduce((acc, h) => acc + estimateAttemptTtsCost(h, primaryMode), 0);

    if (!canSpendExtraTts(splitCost)) {
      budgetExhaustedNote = `retry_budget_exhausted (${retryBudget.extraTtsUsed}/${retryBudget.extraTtsLimit})`;
    } else {
      consumeExtraTts(splitCost);
      retriesUsed += 1;
      const halfPcms: Buffer[] = [];
      const halfMethods: string[] = [];
      const halfGenModes: Array<"mode_a" | "mode_b"> = [];
      const halfLufsBefore: Array<number | null> = [];
      const halfLufsAfter: Array<number | null> = [];
      const halfSentStyles: string[] = [];
      const halfSentTexts: string[] = [];
      const halfSpokenTexts: Array<string | undefined> = [];
      const halfQas: TurnQaStatus[] = [];
      const halfReasons: Array<string | undefined> = [];
      let allHalvesPassed = true;

      for (const halfTurns of halves) {
        attemptCounter += 1;
        const halfAttempt = await runSingleSubBlockAttempt(ai, {
          subTurns: halfTurns,
          speakerMap,
          uniqueSpeakers,
          forceMode: primaryMode,
          useDeliveryEmotions,
          attemptNumber: attemptCounter,
          stage: "split_half",
          startingCompletedBlocks,
          blocksCompletedSoFar,
          totalProjectBlocks,
        });
        accumulate(halfAttempt);
        if (halfAttempt.quotaPaused) {
          return buildQuotaPausedReturn(halfAttempt.quotaPauseMessageRu);
        }

        if (halfAttempt.qaEval.passed) {
          halfPcms.push(...halfAttempt.clips.map((c) => c.pcm));
          halfMethods.push(...halfAttempt.clips.map((c) => c.method));
          halfGenModes.push(...halfTurns.map(() => halfAttempt.generationMode));
          halfLufsBefore.push(...halfAttempt.clips.map((c) => c.lufsBefore ?? null));
          halfLufsAfter.push(...halfAttempt.clips.map((c) => c.lufsAfter ?? null));
          halfSentStyles.push(...halfAttempt.clips.map((c) => c.sentStyle ?? ""));
          halfSentTexts.push(...halfAttempt.clips.map((c) => c.sentText ?? ""));
          halfSpokenTexts.push(...halfAttempt.clips.map((c) => c.spokenText));
          halfQas.push(...halfTurns.map(() => "retried" as TurnQaStatus));
          halfReasons.push(
            ...halfTurns.map(() => `Исправлено делением пополам (${firstFailureSummary})`)
          );
        } else {
          // --- ПОПЫТКА 4 (для провалившейся половины): Mode B (если хватает лимита) ---
          const modeBCost = estimateAttemptTtsCost(halfTurns, "B");
          if (!canSpendExtraTts(modeBCost)) {
            allHalvesPassed = false;
            const failReason = `${halfAttempt.qaEval.reasons.join("; ") || firstFailureSummary}; retry_budget_exhausted (${retryBudget.extraTtsUsed}/${retryBudget.extraTtsLimit})`;
            halfPcms.push(...halfAttempt.clips.map((c) => c.pcm));
            halfMethods.push(...halfAttempt.clips.map((c) => c.method));
            halfGenModes.push(...halfTurns.map(() => halfAttempt.generationMode));
            halfLufsBefore.push(...halfAttempt.clips.map((c) => c.lufsBefore ?? null));
            halfLufsAfter.push(...halfAttempt.clips.map((c) => c.lufsAfter ?? null));
            halfSentStyles.push(...halfAttempt.clips.map((c) => c.sentStyle ?? ""));
            halfSentTexts.push(...halfAttempt.clips.map((c) => c.sentText ?? ""));
            halfSpokenTexts.push(...halfAttempt.clips.map((c) => c.spokenText));
            halfQas.push(...halfTurns.map(() => "failed" as TurnQaStatus));
            halfReasons.push(...halfTurns.map(() => failReason));
            continue;
          }

          consumeExtraTts(modeBCost);
          retriesUsed += 1;
          attemptCounter += 1;
          const modeBAttempt = await runSingleSubBlockAttempt(ai, {
            subTurns: halfTurns,
            speakerMap,
            uniqueSpeakers,
            forceMode: "B",
            useDeliveryEmotions,
            attemptNumber: attemptCounter,
            stage: "mode_b",
            startingCompletedBlocks,
            blocksCompletedSoFar,
            totalProjectBlocks,
          });
          accumulate(modeBAttempt);
          if (modeBAttempt.quotaPaused) {
            return buildQuotaPausedReturn(modeBAttempt.quotaPauseMessageRu);
          }

          if (modeBAttempt.qaEval.passed) {
            halfPcms.push(...modeBAttempt.clips.map((c) => c.pcm));
            halfMethods.push(...modeBAttempt.clips.map((c) => c.method));
            halfGenModes.push(...halfTurns.map(() => "mode_b" as const));
            halfLufsBefore.push(...modeBAttempt.clips.map((c) => c.lufsBefore ?? null));
            halfLufsAfter.push(...modeBAttempt.clips.map((c) => c.lufsAfter ?? null));
            halfSentStyles.push(...modeBAttempt.clips.map((c) => c.sentStyle ?? ""));
            halfSentTexts.push(...modeBAttempt.clips.map((c) => c.sentText ?? ""));
            halfSpokenTexts.push(...modeBAttempt.clips.map((c) => c.spokenText));
            halfQas.push(...halfTurns.map(() => "retried" as TurnQaStatus));
            halfReasons.push(
              ...halfTurns.map(() => `Исправлено в режиме 1 голос/запрос (${firstFailureSummary})`)
            );
          } else {
            allHalvesPassed = false;
            const chosen =
              modeBAttempt.qaEval.reasons.length <= halfAttempt.qaEval.reasons.length
                ? modeBAttempt
                : halfAttempt;
            const failReason = chosen.qaEval.reasons.join("; ") || firstFailureSummary;
            halfPcms.push(...chosen.clips.map((c) => c.pcm));
            halfMethods.push(...chosen.clips.map((c) => c.method));
            halfGenModes.push(...halfTurns.map(() => chosen.generationMode));
            halfLufsBefore.push(...chosen.clips.map((c) => c.lufsBefore ?? null));
            halfLufsAfter.push(...chosen.clips.map((c) => c.lufsAfter ?? null));
            halfSentStyles.push(...chosen.clips.map((c) => c.sentStyle ?? ""));
            halfSentTexts.push(...chosen.clips.map((c) => c.sentText ?? ""));
            halfSpokenTexts.push(...chosen.clips.map((c) => c.spokenText));
            halfQas.push(...halfTurns.map(() => "failed" as TurnQaStatus));
            halfReasons.push(...halfTurns.map(() => failReason));
          }
        }
      }

      if (allHalvesPassed && !bypassCache) {
        // Кэшируем ТОЛЬКО целый подблок, если обе половины прошли QA!
        saveCachedBlockPcmsV3(
          cacheHash,
          halfPcms,
          halfMethods,
          "retried",
          halfGenModes,
          halfLufsBefore,
          halfLufsAfter
        );
      }

      return {
        pcms: halfPcms,
        methods: halfMethods,
        generationModes: halfGenModes,
        lufsBefore: halfLufsBefore,
        lufsAfter: halfLufsAfter,
        sentStyles: halfSentStyles,
        sentTexts: halfSentTexts,
        spokenTexts: halfSpokenTexts,
        qas: halfQas,
        qaReasons: halfReasons,
        ttsCalls: totalTts,
        transcribeCalls: totalTranscribe,
        ttsWallTimeMs: totalTtsWallMs,
        alignWallTimeMs: totalAlignWallMs,
        heardTranscripts,
        retriesUsed,
        providers,
      };
    }
  }

  // Одиночная реплика в подблоке: пробуем Mode B как последний шаг (если хватает лимита)
  if (!budgetExhaustedNote && primaryMode === "A") {
    const modeBCost = estimateAttemptTtsCost(subTurns, "B");
    if (canSpendExtraTts(modeBCost)) {
      consumeExtraTts(modeBCost);
      retriesUsed += 1;
      attemptCounter += 1;
      const modeBAttempt = await runSingleSubBlockAttempt(ai, {
        subTurns,
        speakerMap,
        uniqueSpeakers,
        forceMode: "B",
        useDeliveryEmotions,
        attemptNumber: attemptCounter,
        stage: "mode_b",
        startingCompletedBlocks,
        blocksCompletedSoFar,
        totalProjectBlocks,
      });
      accumulate(modeBAttempt);
      if (modeBAttempt.qaEval.passed) {
        const mp = modeBAttempt.clips.map((c) => c.pcm);
        const mm = modeBAttempt.clips.map((c) => c.method);
        const mGenModes = subTurns.map(() => "mode_b" as const);
        const mLufsBefore = modeBAttempt.clips.map((c) => c.lufsBefore ?? null);
        const mLufsAfter = modeBAttempt.clips.map((c) => c.lufsAfter ?? null);
        if (!bypassCache) {
          saveCachedBlockPcmsV3(
            cacheHash,
            mp,
            mm,
            "retried",
            mGenModes,
            mLufsBefore,
            mLufsAfter
          );
        }
        return {
          pcms: mp,
          methods: mm,
          generationModes: mGenModes,
          lufsBefore: mLufsBefore,
          lufsAfter: mLufsAfter,
          sentStyles: modeBAttempt.clips.map((c, idx) => c.sentStyle ?? resolvedSentStyles[idx]),
          sentTexts: modeBAttempt.clips.map((c, idx) => c.sentText ?? resolvedSentTexts[idx]),
          spokenTexts: modeBAttempt.clips.map((c) => c.spokenText),
          qas: subTurns.map(() => "retried"),
          qaReasons: subTurns.map(() => `Исправлено в режиме 1 голос/запрос (${firstFailureSummary})`),
          ttsCalls: totalTts,
          transcribeCalls: totalTranscribe,
          ttsWallTimeMs: totalTtsWallMs,
          alignWallTimeMs: totalAlignWallMs,
          heardTranscripts,
          retriesUsed,
          providers,
        };
      }
      if (modeBAttempt.qaEval.reasons.length <= bestFallbackAttempt.qaEval.reasons.length) {
        bestFallbackAttempt = modeBAttempt;
      }
    } else {
      budgetExhaustedNote = `retry_budget_exhausted (${retryBudget.extraTtsUsed}/${retryBudget.extraTtsLimit})`;
    }
  }

  // Провал всех шагов или исчерпание лимита переделок: НИКОГДА не кэшируем!
  const baseFailReason = bestFallbackAttempt.qaEval.reasons.join("; ") || firstFailureSummary;
  const finalFailReason = budgetExhaustedNote
    ? `${baseFailReason}; ${budgetExhaustedNote}`
    : baseFailReason;
  return {
    pcms: bestFallbackAttempt.clips.map((c) => c.pcm),
    methods: bestFallbackAttempt.clips.map((c) => c.method),
    generationModes: subTurns.map(() => bestFallbackAttempt.generationMode),
    lufsBefore: bestFallbackAttempt.clips.map((c) => c.lufsBefore ?? null),
    lufsAfter: bestFallbackAttempt.clips.map((c) => c.lufsAfter ?? null),
    sentStyles: bestFallbackAttempt.clips.map((c, idx) => c.sentStyle ?? resolvedSentStyles[idx]),
    sentTexts: bestFallbackAttempt.clips.map((c, idx) => c.sentText ?? resolvedSentTexts[idx]),
    spokenTexts: bestFallbackAttempt.clips.map((c) => c.spokenText),
    qas: subTurns.map(() => "failed"),
    qaReasons: subTurns.map(() => finalFailReason),
    ttsCalls: totalTts,
    transcribeCalls: totalTranscribe,
    ttsWallTimeMs: totalTtsWallMs,
    alignWallTimeMs: totalAlignWallMs,
    heardTranscripts,
    retriesUsed,
    providers,
  };
}

// =========================================================================
// MAIN BATCH ENTRY POINT
// =========================================================================

export async function synthesizeDialogueInMacroBlocks(
  ai: GoogleGenAI,
  params: {
    turns: BatchInputTurn[];
    speakerMap: Map<string, ResolvedBatchSpeaker>;
    strictTimeWindow: boolean;
    useDeliveryEmotions?: boolean;
    pronunciationDictionary?: ReadonlyArray<Partial<PronunciationDictionaryEntry>> | null;
    startingCompletedBlocks?: number;
    totalProjectBlocks?: number;
    totalProjectSubBlocks?: number;
    maxExtraTtsCalls?: number;
    bypassCache?: boolean;
  }
): Promise<BatchDialogueExecutionResult> {
  const {
    turns: rawInputTurns,
    speakerMap,
    strictTimeWindow,
    useDeliveryEmotions = true,
    pronunciationDictionary,
    bypassCache = false,
  } = params;

  // Готовим каждый BatchInputTurn через общий конвейер:
  // словарь произношения -> normalizeUzbekSpeech -> <laugh> -> базовый стиль + эмоции.
  // Исходное поле `turn.text` сохраняется нетронутым для субтитров/таблицы/экспорта!
  const turns = rawInputTurns.map((t) =>
    prepareBatchTurnForTts(t, speakerMap.get(t.speakerId), {
      useDeliveryEmotions,
      pronunciationDictionary,
    })
  );

  const uniqueSpeakers = Array.from(speakerMap.values());
  const usesPersistentVoice = uniqueSpeakers.some((s) => isPersistentVoiceSpeaker(s));
  const canUseModeA = !usesPersistentVoice && uniqueSpeakers.length <= 2 && uniqueSpeakers.length >= 1;

  // Если клиент уже разбил ПОЛНЫЙ сценарий через planDialogueSubBlocks и передал plannedSubBlockIndex,
  // сохраняем точные границы подблоков полного сценария (иначе планируем здесь же).
  const hasExplicitSubBlockPlan =
    turns.length > 0 &&
    turns.every(
      (t) => typeof t.plannedSubBlockIndex === "number" && Number.isFinite(t.plannedSubBlockIndex)
    );

  const plannedSubBlocks: Array<{
    globalSubBlockIndex: number;
    startTimecode: string;
    endTimecode: string;
    turns: BatchInputTurn[];
  }> = [];

  if (hasExplicitSubBlockPlan) {
    const formatTc = (sec?: number): string => {
      if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 0) return "00:00";
      const total = Math.round(sec);
      const mins = Math.floor(total / 60);
      const secs = total % 60;
      return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    };
    let currentIdx: number | null = null;
    let currentTurns: BatchInputTurn[] = [];
    const flushExplicit = () => {
      if (currentTurns.length === 0 || currentIdx === null) return;
      plannedSubBlocks.push({
        globalSubBlockIndex: currentIdx,
        startTimecode: formatTc(currentTurns[0]?.startSec),
        endTimecode: formatTc(
          currentTurns[currentTurns.length - 1]?.endSec ??
            currentTurns[currentTurns.length - 1]?.startSec
        ),
        turns: currentTurns,
      });
      currentTurns = [];
    };
    for (const t of turns) {
      const idx = Number(t.plannedSubBlockIndex);
      if (currentIdx !== null && idx !== currentIdx) {
        flushExplicit();
      }
      currentIdx = idx;
      currentTurns.push(t);
    }
    flushExplicit();
  } else {
    const autoPlanned = planDialogueSubBlocks(turns, {
      maxTurns: DUBBING_MODELS_CONFIG.subBlockMaxTurns,
      maxWindowSec: DUBBING_MODELS_CONFIG.subBlockMaxSec,
      macroBlockOptions: {
        targetSize: 22,
        minSize: 12,
        maxSize: 25,
        minPauseSec: 0.5,
        maxInputTokens: 5800,
      },
    });
    const startingBase = params.startingCompletedBlocks || 0;
    for (let i = 0; i < autoPlanned.length; i++) {
      plannedSubBlocks.push({
        globalSubBlockIndex: startingBase + i,
        startTimecode: autoPlanned[i].startTimecode,
        endTimecode: autoPlanned[i].endTimecode,
        turns: autoPlanned[i].turns,
      });
    }
  }

  const totalProjectBlocks = Math.max(
    plannedSubBlocks.length,
    params.totalProjectSubBlocks || params.totalProjectBlocks || plannedSubBlocks.length
  );
  const startingCompleted = params.startingCompletedBlocks || 0;

  // Лимит переделок: лишних вызовов TTS строго не больше 25% от числа подблоков
  const extraTtsLimit =
    typeof params.maxExtraTtsCalls === "number" && Number.isFinite(params.maxExtraTtsCalls)
      ? Math.max(0, Math.floor(params.maxExtraTtsCalls))
      : Math.floor(totalProjectBlocks * 0.25);

  const retryBudget: RetryBudgetTracker = {
    extraTtsUsed: 0,
    extraTtsLimit,
  };

  const finalResults: BatchSynthesizedTurnResult[] = [];
  const failedSubBlocks: FailedSubBlockSummary[] = [];
  let totalTtsCalls = 0;
  let totalTranscribeCalls = 0;
  let totalTtsWallTimeMs = 0;
  let totalAlignWallTimeMs = 0;
  const allHeardTranscripts: string[] = [];
  let totalRetriesUsed = 0;
  const providersUsed = new Set<"google" | "kie.ai" | "cache" | "fake">();
  let subBlocksCompleted = 0;
  let quotaPaused = false;
  let quotaPauseMessageRu: string | undefined;
  let runningEffectiveEndSec = 0;
  let globalTurnCounter = 0;

  for (let sbIdx = 0; sbIdx < plannedSubBlocks.length; sbIdx++) {
    const plannedSb = plannedSubBlocks[sbIdx];
    const subTurns = plannedSb.turns;

    const subRes = await executeSubBlockWithQaAndEscalation(ai, {
      subTurns,
      speakerMap,
      uniqueSpeakers,
      canUseModeA,
      useDeliveryEmotions,
      bypassCache,
      startingCompletedBlocks: startingCompleted,
      blocksCompletedSoFar: subBlocksCompleted,
      totalProjectBlocks,
      retryBudget,
    });

    totalTtsCalls += subRes.ttsCalls;
    totalTranscribeCalls += subRes.transcribeCalls;
    totalTtsWallTimeMs += subRes.ttsWallTimeMs;
    totalAlignWallTimeMs += subRes.alignWallTimeMs;
    allHeardTranscripts.push(...subRes.heardTranscripts);
    totalRetriesUsed += subRes.retriesUsed;
    for (const p of subRes.providers) providersUsed.add(p);

    if (subRes.quotaPaused) {
      quotaPaused = true;
      quotaPauseMessageRu = subRes.quotaPauseMessageRu;
      break;
    }

    if (subRes.qas.some((q) => q === "failed")) {
      const uniqReasons = Array.from(
        new Set(subRes.qaReasons.filter((r): r is string => Boolean(r && r.trim())))
      );
      failedSubBlocks.push({
        subBlockIndex: plannedSb.globalSubBlockIndex,
        startTimecode: plannedSb.startTimecode,
        endTimecode: plannedSb.endTimecode,
        turnIds: subTurns.map((t) => t.id),
        reasons: uniqReasons.length > 0 ? uniqReasons : ["qa_failed"],
      });
    }

    for (let i = 0; i < subTurns.length; i++) {
      const turn = subTurns[i];
      const rawPcm = subRes.pcms[i] || Buffer.alloc(24000, 0);
      const origStart = typeof turn.startSec === "number" ? turn.startSec : 0;
      const incomingShiftSec =
        strictTimeWindow && globalTurnCounter > 0
          ? Math.max(0, runningEffectiveEndSec + 0.08 - origStart)
          : 0;
      const fitted = await fitSlicedTurnToTimecode(
        rawPcm,
        turn,
        strictTimeWindow,
        incomingShiftSec
      );
      const effectiveStart =
        strictTimeWindow && globalTurnCounter > 0
          ? Math.max(origStart, runningEffectiveEndSec + 0.08)
          : origStart;
      runningEffectiveEndSec = effectiveStart + fitted.dubbedDurationSec;
      globalTurnCounter += 1;

      const wavBuf = buildWav24k(fitted.pcm);

      finalResults.push({
        index: turn.index,
        id: turn.id,
        speakerId: turn.speakerId,
        speakerName: turn.speakerName,
        text: turn.text,
        pcm: fitted.pcm,
        wavBase64: wavBuf.toString("base64"),
        durationSec: fitted.dubbedDurationSec,
        originalDurationSec: fitted.originalDurationSec,
        dubbedDurationSec: fitted.dubbedDurationSec,
        atempoApplied: fitted.atempoApplied,
        rephraseAttempts: 0,
        fitStepApplied: fitted.fitStepApplied,
        syncStatus: fitted.syncStatus,
        slicingMethod: subRes.methods[i] || "batch",
        generationMode: subRes.generationModes[i] || (canUseModeA ? "mode_a" : "mode_b"),
        lufsBefore: subRes.lufsBefore[i] ?? null,
        lufsAfter: subRes.lufsAfter[i] ?? null,
        sentStyle: subRes.sentStyles[i],
        sentText: subRes.sentTexts[i],
        spokenText: subRes.spokenTexts[i],
        qa: subRes.qas[i] || "ok",
        qaReason: subRes.qaReasons[i],
        needsShorten: fitted.needsShorten,
        subBlockIndex: plannedSb.globalSubBlockIndex,
      });
    }

    subBlocksCompleted += 1;
  }

  let okCount = 0;
  let adjustedCount = 0;
  let overflowCount = 0;
  let qaOk = 0;
  let qaRetried = 0;
  let qaFailed = 0;
  let needsShortenCount = 0;
  for (const r of finalResults) {
    if (r.syncStatus === "overflow") overflowCount++;
    else if (r.syncStatus === "adjusted") adjustedCount++;
    else okCount++;

    if (r.qa === "failed") qaFailed++;
    else if (r.qa === "retried") qaRetried++;
    else qaOk++;

    if (r.needsShorten) needsShortenCount++;
  }

  const providerSummary: BatchDialogueExecutionResult["provider"] =
    providersUsed.size === 0
      ? "cache"
      : providersUsed.size === 1
        ? Array.from(providersUsed)[0]
        : "mixed";

  const quota = getTtsQuotaStatus();

  return {
    turns: finalResults,
    ttsCallsUsed: totalTtsCalls,
    transcribeCallsUsed: totalTranscribeCalls,
    extraTtsCallsUsed: retryBudget.extraTtsUsed,
    extraTtsBudget: retryBudget.extraTtsLimit,
    ttsWallTimeMs: totalTtsWallTimeMs,
    alignWallTimeMs: totalAlignWallTimeMs,
    heardTranscripts: allHeardTranscripts,
    provider: providerSummary,
    modeUsed:
      providerSummary === "cache"
        ? "cache"
        : providerSummary === "fake"
          ? "fake"
          : canUseModeA
            ? "mode_a_multispeaker"
            : "mode_b_per_speaker",
    blocksTotal: plannedSubBlocks.length,
    blocksCompleted: subBlocksCompleted,
    subBlocksTotal: plannedSubBlocks.length,
    subBlocksCompleted,
    retriesUsed: totalRetriesUsed,
    failedSubBlocks,
    quotaPaused,
    quotaPauseMessageRu,
    stats: {
      ok: okCount,
      adjusted: adjustedCount,
      overflow: overflowCount,
      qaOk,
      qaRetried,
      qaFailed,
      needsShorten: needsShortenCount,
    },
    quotaRemaining: quota.remaining,
    quotaLimit: quota.limit,
  };
}

/**
 * Пункт 5: Перегенерация одной реплики в режиме A с контекстом [предыдущая, нужная, следующая],
 * теми же двумя голосами и стилями. После нарезки и выравнивания громкости BS.1770
 * вырезается и возвращается ТОЛЬКО клип нужной реплики.
 * Fallback на Mode B — только для клонированных голосов или если Mode A не смог выделить нужную реплику.
 */
export async function synthesizeSingleTurnInModeAContext(
  ai: GoogleGenAI,
  params: {
    contextTurns: BatchInputTurn[];
    targetIndex: number;
    speakerMap: Map<string, ResolvedBatchSpeaker>;
    strictTimeWindow: boolean;
    useDeliveryEmotions?: boolean;
    pronunciationDictionary?: ReadonlyArray<Partial<PronunciationDictionaryEntry>> | null;
  }
): Promise<{
  turn: BatchSynthesizedTurnResult;
  ttsCallsUsed: number;
  transcribeCallsUsed: number;
  provider: "google" | "kie.ai" | "fake";
}> {
  const {
    contextTurns: rawContext,
    targetIndex,
    speakerMap,
    strictTimeWindow,
    useDeliveryEmotions = true,
    pronunciationDictionary,
  } = params;

  const preparedContext = rawContext.map((t) =>
    prepareBatchTurnForTts(t, speakerMap.get(t.speakerId), {
      useDeliveryEmotions,
      pronunciationDictionary,
    })
  );
  const targetTurn = preparedContext[targetIndex];
  if (!targetTurn) {
    throw new Error(`Invalid targetIndex=${targetIndex} for context length ${preparedContext.length}`);
  }

  const uniqueSpeakers = Array.from(speakerMap.values());
  const usesPersistentVoice = uniqueSpeakers.some((s) => isPersistentVoiceSpeaker(s));
  const canUseModeA = !usesPersistentVoice && uniqueSpeakers.length <= 2 && uniqueSpeakers.length >= 1;

  let ttsCallsUsed = 0;
  let transcribeCallsUsed = 0;

  if (canUseModeA) {
    const attempt = await runSingleSubBlockAttempt(ai, {
      subTurns: preparedContext,
      speakerMap,
      uniqueSpeakers,
      forceMode: "A",
      useDeliveryEmotions,
      attemptNumber: 1,
      stage: "primary",
      startingCompletedBlocks: 0,
      blocksCompletedSoFar: 0,
      totalProjectBlocks: 1,
    });
    ttsCallsUsed += attempt.ttsCalls;
    transcribeCallsUsed += attempt.transcribeCalls;

    const targetClip = attempt.clips[targetIndex];
    if (
      targetClip &&
      targetClip.method !== "missing_turn" &&
      targetClip.pcm.length > 0
    ) {
      const fitted = await fitSlicedTurnToTimecode(
        targetClip.pcm,
        targetTurn,
        strictTimeWindow,
        0
      );
      const wavBuf = buildWav24k(fitted.pcm);
      const targetQaFailed =
        !attempt.qaEval.passed &&
        (attempt.qaEval.badClipIndices.includes(targetIndex) ||
          attempt.qaEval.badClipIndices.length === 0);

      return {
        turn: {
          index: targetTurn.index,
          id: targetTurn.id,
          speakerId: targetTurn.speakerId,
          speakerName: targetTurn.speakerName,
          text: targetTurn.text,
          pcm: fitted.pcm,
          wavBase64: wavBuf.toString("base64"),
          durationSec: fitted.dubbedDurationSec,
          originalDurationSec: fitted.originalDurationSec,
          dubbedDurationSec: fitted.dubbedDurationSec,
          atempoApplied: fitted.atempoApplied,
          rephraseAttempts: 0,
          fitStepApplied: fitted.fitStepApplied,
          syncStatus: fitted.syncStatus,
          slicingMethod: targetClip.method,
          generationMode: "mode_a",
          lufsBefore: targetClip.lufsBefore ?? null,
          lufsAfter: targetClip.lufsAfter ?? null,
          sentStyle: targetClip.sentStyle,
          sentText: targetClip.sentText,
          spokenText: targetClip.spokenText,
          qa: targetQaFailed ? "failed" : "ok",
          qaReason: targetQaFailed ? attempt.qaEval.reasons.join("; ") : undefined,
          needsShorten: fitted.needsShorten,
          subBlockIndex: targetTurn.plannedSubBlockIndex ?? 0,
        },
        ttsCallsUsed,
        transcribeCallsUsed,
        provider: attempt.providers[0] || "google",
      };
    }
  }

  // Fallback Mode B (клонированный голос или Mode A не смог выделить нужную реплику)
  const sp = speakerMap.get(targetTurn.speakerId) || uniqueSpeakers[0];
  const single = await synthesizeMissingSingleTurnPcm(
    ai,
    targetTurn,
    sp,
    useDeliveryEmotions
  );
  ttsCallsUsed += single.provider === "fake" ? 0 : 1;

  const leveled = levelSubBlockClipsLoudness([
    {
      pcm: single.pcm,
      speaker: targetTurn.speakerId,
      style: single.sentStyle,
    },
  ])[0];

  const fitted = await fitSlicedTurnToTimecode(
    leveled?.pcm ?? single.pcm,
    targetTurn,
    strictTimeWindow,
    0
  );
  const wavBuf = buildWav24k(fitted.pcm);

  return {
    turn: {
      index: targetTurn.index,
      id: targetTurn.id,
      speakerId: targetTurn.speakerId,
      speakerName: targetTurn.speakerName,
      text: targetTurn.text,
      pcm: fitted.pcm,
      wavBase64: wavBuf.toString("base64"),
      durationSec: fitted.dubbedDurationSec,
      originalDurationSec: fitted.originalDurationSec,
      dubbedDurationSec: fitted.dubbedDurationSec,
      atempoApplied: fitted.atempoApplied,
      rephraseAttempts: 0,
      fitStepApplied: fitted.fitStepApplied,
      syncStatus: fitted.syncStatus,
      slicingMethod: "single_mode_b",
      generationMode: "mode_b",
      lufsBefore: leveled?.lufsBefore ?? null,
      lufsAfter: leveled?.lufsAfter ?? null,
      sentStyle: single.sentStyle,
      sentText: single.sentText,
      qa: "ok",
      needsShorten: fitted.needsShorten,
      subBlockIndex: targetTurn.plannedSubBlockIndex ?? 0,
    },
    ttsCallsUsed,
    transcribeCallsUsed,
    provider: single.provider,
  };
}

