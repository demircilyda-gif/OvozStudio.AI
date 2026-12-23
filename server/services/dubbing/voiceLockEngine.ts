import crypto from "crypto";
import fs from "fs";
import path from "path";
import os from "os";
import { execFileSync } from "child_process";
import ffmpegStatic from "ffmpeg-static";
import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import { DUBBING_MODELS_CONFIG } from "../../config/dubbingModels.ts";
import {
  extractRawPcm24k,
  buildWav24k,
  detectSilenceRuns,
  slicePcmByAlignmentSegments,
  sliceBatchPcmByVad,
  trimSilenceEdgesPcm,
  isFakeDubbingTtsEnabled,
  generateSyntheticBlockPcm,
  generateSyntheticTurnPcm,
  PCM_SAMPLE_RATE,
  PCM_BYTES_PER_SEC,
  type LostAudioGapReport,
  type ParsedAlignmentRow,
  type SlicedTurnClip,
} from "./batchAudioSlicer.ts";
import {
  levelSubBlockClipsLoudness,
  measureIntegratedLufsPcm,
  measurePeakDbfsPcm,
  measureTruePeakDbfsPcm,
} from "./loudnessLeveler.ts";
import {
  extractVoiceLockSafeEmotion,
  prepareTurnTextForTts,
  VOICE_LOCK_ALLOWED_STYLES,
} from "../../../src/utils/dubbingStyle.ts";
import {
  normalizePronunciationDictionary,
  type PronunciationDictionaryEntry,
} from "../../../src/utils/pronunciationDictionary.ts";
import { countSyllables } from "../verbatimStoryboardService.ts";
import { recordGoogleTtsCalls, getTtsQuotaStatus } from "../tts/ttsQuotaTracker.ts";
import {
  type BatchInputTurn,
  type BatchSynthesizedTurnResult,
  type ClipRetranscriptionVerdict,
  type ResolvedBatchSpeaker,
  type SpeakerVoiceType,
  type TurnQaStatus,
  buildSingleSpeakerVoiceConfig,
  emitTtsPayloadObservation,
  evaluateClipCompleteness,
  evaluateSubBlockQa,
  fitSlicedTurnToTimecode,
  isStoredVoiceId,
  resolveEffectiveVoiceType,
  stripLegacyPauseArtifacts,
  tokenizeForQa,
  validateStoredVoiceBeforeTts,
  type ValidatedStoredVoiceInfo,
} from "./batchDialogueEngine.ts";
import { planVoiceLockChunks } from "../../../src/utils/voiceLockChunks.ts";
import {
  computePitchAnchorHz,
  evaluateChunkDrift,
  parseIdentityVerdict,
  type VoiceChunkPitch,
} from "./voiceDriftGate.ts";

export const VOICE_LOCK_PIPELINE_VERSION = "voice-lock-v1";
/** Версия кэша для треков, собранных из коротких частей с проверкой тона */
export const VOICE_LOCK_CHUNKED_PIPELINE_VERSION = "voice-lock-v2-chunked";
/** Дополнительных дублей на одну часть, если голос ушёл от эталона */
export const VOICE_LOCK_MAX_CHUNK_RETRIES = 2;
const VOICE_LOCK_CHUNK_CONCURRENCY = 2;

/** Откат на один длинный запрос на спикера: VOICE_LOCK_CHUNKED=0 */
export function isVoiceLockChunkedEnabled(): boolean {
  return process.env.VOICE_LOCK_CHUNKED !== "0";
}

function currentVoiceLockPipelineVersion(): string {
  return isVoiceLockChunkedEnabled()
    ? VOICE_LOCK_CHUNKED_PIPELINE_VERSION
    : VOICE_LOCK_PIPELINE_VERSION;
}
export const VOICE_LOCK_MAX_SPEECH_SEC_PER_SPEAKER = 600;
export const VOICE_LOCK_MAX_TOKENS_PER_SPEAKER = 7500;
export const VOICE_LOCK_CACHE_DIR = path.resolve(process.cwd(), "data", "voice-lock-cache");

function ensureVoiceLockCacheDir() {
  if (!fs.existsSync(VOICE_LOCK_CACHE_DIR)) {
    fs.mkdirSync(VOICE_LOCK_CACHE_DIR, { recursive: true });
  }
}

export interface VoiceLockAcousticsSegment {
  label: "beginning" | "middle" | "end" | string;
  startSec: number;
  endSec: number;
  durSec: number;
  f0MedHz: number;
  f0P10Hz: number;
  f0P90Hz: number;
  centroidHz: number;
  tiltDb: number;
  hnrProxy: number;
  mfcc: number[];
}

export interface VoiceLockIdentityWindowResult {
  windowIndex: number;
  startSec: number;
  endSec: number;
  sameSpeaker: boolean;
  issueRu?: string;
}

export interface VoiceLockIdentityQaResult {
  sameSpeakerBeginning: boolean;
  sameSpeakerMiddle: boolean;
  sameSpeakerEnd: boolean;
  driftDetected: boolean;
  confidence: number;
  explanationRu: string;
  passed: boolean;
  usedApiCall: boolean;
  windowsChecked?: number;
  windowResults?: VoiceLockIdentityWindowResult[];
}

export interface SpeakerTurnAcousticMetrics {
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
}

export interface SpeakerTurnOutlierResult {
  turnId: string;
  globalIndex?: number;
  listenFlag: boolean;
  listenReasons: string[];
  metrics: SpeakerTurnAcousticMetrics;
}

export interface VoiceLockTurnAlignmentDetail {
  turnId: string;
  globalIndex: number;
  speakerTurnIndex: number;
  startSec: number;
  endSec: number;
  spokenText: string;
  found: boolean;
  confidence: number;
  method: string;
  boundarySnapped: boolean;
  boundaryIssue?: string;
  sentText: string;
  sentStyle: string;
  lufsBefore: number | null;
  lufsAfter: number | null;
  truePeakAfterDbfs: number | null;
  listenFlag?: boolean;
  listenReasons?: string[];
  acousticMetrics?: SpeakerTurnAcousticMetrics;
}

export interface VoiceLockSpeakerTrackReport {
  speakerId: string;
  speakerName: string;
  gender: "male" | "female";
  voiceType: SpeakerVoiceType;
  voiceId: string;
  identityVersion: string;
  cacheKey: string;
  fromCache: boolean;
  status: "ok" | "failed";
  failureReasons: string[];
  warnings?: string[];
  badClipIndices?: number[];
  okTurns?: number;
  failedTurns?: number;
  turnCount: number;
  partsSentCount: number;
  expectedSpeechSec: number;
  estimatedTokens: number;
  rawDurationSec: number;
  ttsCallsUsed: number;
  alignmentCallsUsed: number;
  identityQaCallsUsed: number;
  ttsWallTimeMs: number;
  alignmentWallTimeMs: number;
  identityQaWallTimeMs: number;
  rawPcm: Buffer;
  rawWavBuffer: Buffer;
  sentStyles: Array<{ turnId: string; globalIndex: number; intonationRu: string; style: string }>;
  turnDetails: VoiceLockTurnAlignmentDetail[];
  acoustics: {
    beginning: VoiceLockAcousticsSegment;
    middle: VoiceLockAcousticsSegment;
    end: VoiceLockAcousticsSegment;
    windows?: VoiceLockAcousticsSegment[];
    mfccDistBegMid: number;
    mfccDistBegEnd: number;
    mfccDistMidEnd: number;
  };
  identityQa: VoiceLockIdentityQaResult;
  lostAudioGaps?: LostAudioGapReport[];
  clipRetranscriptionCallsUsed?: number;
  /** Части трека и их отклонение от эталона (пусто в режиме одного запроса и из кэша) */
  chunks?: VoiceLockChunkReport[];
}

export interface VoiceLockExecutionResult {
  voiceLockMode: "full_speaker_tracks";
  overallSuccess: boolean;
  identityQaPassed: boolean;
  turns: BatchSynthesizedTurnResult[];
  speakerTracks: VoiceLockSpeakerTrackReport[];
  ttsCallsUsed: number;
  alignmentCallsUsed: number;
  identityQaCallsUsed: number;
  transcribeCallsUsed: number;
  ttsWallTimeMs: number;
  alignWallTimeMs: number;
  provider: "google" | "cache" | "fake" | "mixed";
  modeUsed: "voice_lock_full_speaker_tracks";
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
// FAKE TEST HOOKS (used only in automated tests with DUBBING_FAKE_TTS=1)
// =========================================================================

export type VoiceLockSpeakerStage =
  | "validating_voice"
  | "tts"
  | "aligning"
  | "identity_qa"
  | "done"
  | "failed";

export interface VoiceLockSpeakerProgress {
  speakerId: string;
  speakerName: string;
  gender: "male" | "female";
  voiceId: string;
  identityVersion: string;
  stage: VoiceLockSpeakerStage;
  progress: number; // 0..100
  statusTextRu: string;
  error?: string | null;
  fromCache?: boolean;
  turnsCount: number;
  okTurns?: number;
  failedTurns?: number;
  ttsCallsUsed?: number;
}

export interface VoiceLockFakeFault {
  failAlignmentForSpeaker?: boolean;
  failTurnIndex?: number;
  failIdentityQa?: boolean;
  overrideIdentityQa?: Partial<VoiceLockIdentityQaResult>;
  /** Simulate an unexpected runtime crash/error on this speaker's track during Promise.all */
  throwError?: string;
  /** Test hook: physically cut off the last fraction (e.g. 0.4 = 40%) of a turn's sliced clip PCM & heard words */
  truncateLastFractionByTurnIndex?: Record<number, number>;
  /** Test hook: synthesize a turn at fast speed (ratio e.g. 0.55 or >7.5 syl/s) while keeping full spoken words */
  fastCompleteTurnByIndex?: Record<number, number>;
  /** Test hook: override synthetic turn duration in seconds (e.g. long emotional turn >1.6x ratio) */
  overrideTurnDurationSecByIndex?: Record<number, number>;
  /** Test hook: explicitly override the heard text returned by suspect clip re-transcription */
  retranscribeOverrideByTurnIndex?: Record<number, string>;
  /** Test hook: pitch multiplier of a chunk per attempt (attempt 0 = first take) */
  chunkPitchMultiplier?: (chunkIndex: number, attempt: number) => number;
}

export interface VoiceLockChunkReport {
  chunkIndex: number;
  startTurnIndex: number;
  endTurnIndex: number;
  durationSec: number;
  f0MedHz: number;
  semitonesFromAnchor: number;
  worstWindowSemitones: number;
  attempts: number;
  ok: boolean;
}

type VoiceLockFakeFaultInjector = (ctx: {
  speaker: ResolvedBatchSpeaker;
  turns: BatchInputTurn[];
}) => VoiceLockFakeFault | null;

let voiceLockFakeFaultInjector: VoiceLockFakeFaultInjector | null = null;
export function setVoiceLockFakeFaultInjectorForTesting(fn: VoiceLockFakeFaultInjector | null) {
  voiceLockFakeFaultInjector = fn;
}

// =========================================================================
// AUDIO HELPERS (16kHz downsampler for Hydrogen uploads + local DSP metrics)
// =========================================================================

function resolveFfmpegBin(): string {
  const candidates = [
    typeof ffmpegStatic === "string" ? ffmpegStatic : "",
    path.resolve(process.cwd(), "node_modules", "ffmpeg-static", "ffmpeg"),
    "/usr/bin/ffmpeg",
    "ffmpeg",
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === "ffmpeg" || fs.existsSync(c)) return c;
  }
  return "ffmpeg";
}

function decodeAudioBytesToPcm24kMono(rawBytes: Buffer, mimeType?: string): Buffer {
  const mime = String(mimeType || "").toLowerCase();
  if (rawBytes.length >= 44 && rawBytes.subarray(0, 4).toString("ascii") === "RIFF") {
    const sampleRate = rawBytes.readUInt32LE(24);
    const channels = rawBytes.readUInt16LE(22);
    const bitsPerSample = rawBytes.readUInt16LE(34);
    if (sampleRate === PCM_SAMPLE_RATE && channels === 1 && bitsPerSample === 16) {
      return extractRawPcm24k(rawBytes);
    }
  }
  if (mime.includes("l16") || mime.includes("pcm")) {
    return rawBytes.length % 2 === 0 ? rawBytes : rawBytes.subarray(0, rawBytes.length - 1);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ovoz-vlock2-"));
  try {
    const ext = mime.includes("mpeg") || mime.includes("mp3")
      ? ".mp3"
      : mime.includes("ogg")
      ? ".ogg"
      : ".wav";
    const inPath = path.join(tmpDir, `in${ext}`);
    const outPath = path.join(tmpDir, "out.pcm");
    fs.writeFileSync(inPath, rawBytes);
    execFileSync(
      resolveFfmpegBin(),
      ["-y", "-i", inPath, "-ac", "1", "-ar", String(PCM_SAMPLE_RATE), "-f", "s16le", outPath],
      { stdio: "ignore" }
    );
    return fs.readFileSync(outPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function buildWavWithRate(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  const dataSize = pcm.length;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Downsamples 24kHz mono 16-bit PCM to 16kHz mono WAV (exact 3:2 linear resampling)
 * strictly for compact Gemini inlineData uploads to Hydrogen (keeps timing 100% identical,
 * while all audio slicing stays on full-resolution 24kHz PCM).
 */
function buildCompact16kWavFromPcm24k(pcm24k: Buffer): Buffer {
  const nIn = Math.floor(pcm24k.length / 2);
  const nOut = Math.max(1, Math.floor((nIn * 16000) / 24000));
  const out = Buffer.alloc(nOut * 2);
  for (let i = 0; i < nOut; i++) {
    const srcPos = (i * 24000) / 16000;
    const idx0 = Math.min(nIn - 1, Math.floor(srcPos));
    const idx1 = Math.min(nIn - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const s0 = pcm24k.readInt16LE(idx0 * 2);
    const s1 = pcm24k.readInt16LE(idx1 * 2);
    const v = Math.round(s0 + (s1 - s0) * frac);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2);
  }
  return buildWavWithRate(out, 16000);
}

// Local acoustics DSP (F0, centroid, spectral tilt, 12-dim MFCC) — informational metrics
const FFT_N = 512;
const FFT_BINS = FFT_N / 2 + 1;
const N_MELS = 26;
const N_MFCC = 13;
const HANN = new Float32Array(FFT_N);
for (let i = 0; i < FFT_N; i++) HANN[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_N - 1)));

function hzToMel(hz: number) {
  return 2595 * Math.log10(1 + hz / 700);
}
function melToHz(mel: number) {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}
const MEL_FILTERS: Float64Array[] = (() => {
  const melMin = hzToMel(80);
  const melMax = hzToMel(7600);
  const pts: number[] = [];
  for (let i = 0; i < N_MELS + 2; i++) {
    pts.push(melToHz(melMin + (i * (melMax - melMin)) / (N_MELS + 1)));
  }
  const bins = pts.map((hz) => Math.floor(((FFT_N + 1) * hz) / PCM_SAMPLE_RATE));
  const out: Float64Array[] = [];
  for (let m = 1; m <= N_MELS; m++) {
    const f = new Float64Array(FFT_BINS);
    for (let k = bins[m - 1]; k < bins[m]; k++) {
      if (k >= 0 && k < FFT_BINS) f[k] = (k - bins[m - 1]) / Math.max(1, bins[m] - bins[m - 1]);
    }
    for (let k = bins[m]; k <= bins[m + 1]; k++) {
      if (k >= 0 && k < FFT_BINS) f[k] = (bins[m + 1] - k) / Math.max(1, bins[m + 1] - bins[m]);
    }
    out.push(f);
  }
  return out;
})();

function radix2Fft(re: Float64Array, im: Float64Array) {
  const N = re.length;
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
    }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenR = Math.cos(ang);
    const wlenI = Math.sin(ang);
    for (let i = 0; i < N; i += len) {
      let wR = 1;
      let wI = 0;
      for (let j = 0; j < len / 2; j++) {
        const uR = re[i + j];
        const uI = im[i + j];
        const vR = re[i + j + len / 2] * wR - im[i + j + len / 2] * wI;
        const vI = re[i + j + len / 2] * wI + im[i + j + len / 2] * wR;
        re[i + j] = uR + vR;
        im[i + j] = uI + vI;
        re[i + j + len / 2] = uR - vR;
        im[i + j + len / 2] = uI - vI;
        const nwR = wR * wlenR - wI * wlenI;
        wI = wR * wlenI + wI * wlenR;
        wR = nwR;
      }
    }
  }
}

function medianPos(vals: number[]): number {
  const clean = vals.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (clean.length === 0) return 0;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
}

export function analyzeVoiceLockSegmentAcoustics(
  pcm: Buffer,
  gender: "male" | "female",
  label: "beginning" | "middle" | "end" | string,
  startSec: number,
  endSec: number
): VoiceLockAcousticsSegment {
  const n = Math.floor(pcm.length / 2);
  const s = new Float32Array(n);
  for (let i = 0; i < n; i++) s[i] = pcm.readInt16LE(i * 2) / 32768;

  const pe = new Float32Array(n);
  if (n > 0) pe[0] = s[0];
  for (let i = 1; i < n; i++) pe[i] = s[i] - 0.97 * s[i - 1];

  const win = 960;
  const durSecRaw = n / PCM_SAMPLE_RATE;
  const hop = durSecRaw > 8 ? 960 : 480;
  const minLag = Math.floor(PCM_SAMPLE_RATE / (gender === "male" ? 240 : 380));
  const maxLag = Math.floor(PCM_SAMPLE_RATE / (gender === "male" ? 70 : 125));

  const frameRms: number[] = [];
  for (let off = 0; off + win <= n; off += hop) {
    let e = 0;
    for (let i = 0; i < win; i += 2) e += s[off + i] * s[off + i];
    frameRms.push(Math.sqrt((e * 2) / win));
  }
  const sortedRms = [...frameRms].sort((a, b) => a - b);
  const p90 = sortedRms[Math.floor(sortedRms.length * 0.9)] || 0.01;
  const thresh = Math.max(0.008, p90 * 0.25);

  const f0s: number[] = [];
  let hnrSum = 0;
  let hnrCount = 0;
  let centNum = 0;
  let centDen = 0;
  let lowEnergy = 0;
  let highEnergy = 0;
  const mfccSum = new Float64Array(N_MFCC);
  let specFrames = 0;

  for (let off = 0, fi = 0; off + win <= n; off += hop, fi++) {
    if (frameRms[fi] < thresh) continue;
    let e0 = 0;
    for (let i = 0; i < win; i++) e0 += s[off + i] * s[off + i];
    if (e0 <= 1e-8) continue;

    // Coarse-to-fine autocorrelation for F0 (6x+ faster with identical peak lag precision)
    let coarseLag = -1;
    let coarseCorr = -1;
    for (let lag = minLag; lag <= maxLag; lag += 4) {
      let c = 0;
      const limit = win - lag;
      for (let i = 0; i < limit; i += 2) c += s[off + i] * s[off + i + lag];
      const norm = (c * 2) / e0;
      if (norm > coarseCorr) {
        coarseCorr = norm;
        coarseLag = lag;
      }
    }

    let bestLag = -1;
    let bestCorr = 0;
    if (coarseLag > 0) {
      const refStart = Math.max(minLag, coarseLag - 4);
      const refEnd = Math.min(maxLag, coarseLag + 4);
      for (let lag = refStart; lag <= refEnd; lag++) {
        let c = 0;
        const limit = win - lag;
        for (let i = 0; i < limit; i++) c += s[off + i] * s[off + i + lag];
        const norm = c / e0;
        if (norm > bestCorr) {
          bestCorr = norm;
          bestLag = lag;
        }
      }
    }
    if (bestCorr > 0.45 && bestLag > 0) {
      f0s.push(PCM_SAMPLE_RATE / bestLag);
    }
    hnrSum += bestCorr;
    hnrCount++;

    if (off + FFT_N <= n) {
      const reRaw = new Float64Array(FFT_N);
      const imRaw = new Float64Array(FFT_N);
      for (let i = 0; i < FFT_N; i++) reRaw[i] = s[off + i] * HANN[i];
      radix2Fft(reRaw, imRaw);
      for (let k = 1; k < FFT_BINS; k++) {
        const hz = (k * PCM_SAMPLE_RATE) / FFT_N;
        if (hz > 8000) break;
        const p = reRaw[k] * reRaw[k] + imRaw[k] * imRaw[k];
        centNum += hz * p;
        centDen += p;
        if (hz >= 100 && hz < 1000) lowEnergy += p;
        if (hz >= 1000 && hz <= 4000) highEnergy += p;
      }

      const rePe = new Float64Array(FFT_N);
      const imPe = new Float64Array(FFT_N);
      for (let i = 0; i < FFT_N; i++) rePe[i] = pe[off + i] * HANN[i];
      radix2Fft(rePe, imPe);
      const pow = new Float64Array(FFT_BINS);
      for (let k = 0; k < FFT_BINS; k++) {
        pow[k] = (rePe[k] * rePe[k] + imPe[k] * imPe[k]) / FFT_N;
      }
      const logMel = new Float64Array(N_MELS);
      for (let m = 0; m < N_MELS; m++) {
        let sum = 0;
        const filt = MEL_FILTERS[m];
        for (let k = 0; k < FFT_BINS; k++) sum += pow[k] * filt[k];
        logMel[m] = Math.log(sum + 1e-12);
      }
      for (let c = 0; c < N_MFCC; c++) {
        let sum = 0;
        for (let m = 0; m < N_MELS; m++) {
          sum += logMel[m] * Math.cos((Math.PI * c * (m + 0.5)) / N_MELS);
        }
        mfccSum[c] += sum;
      }
      specFrames++;
    }
  }

  f0s.sort((a, b) => a - b);
  const mfcc: number[] = [];
  for (let c = 1; c < N_MFCC; c++) mfcc.push(mfccSum[c] / Math.max(1, specFrames));

  return {
    label,
    startSec: Math.round(startSec * 100) / 100,
    endSec: Math.round(endSec * 100) / 100,
    durSec: Math.round((n / PCM_SAMPLE_RATE) * 100) / 100,
    f0MedHz: Math.round(medianPos(f0s) * 10) / 10,
    f0P10Hz: f0s.length ? Math.round(f0s[Math.floor(f0s.length * 0.1)] * 10) / 10 : 0,
    f0P90Hz: f0s.length ? Math.round(f0s[Math.floor(f0s.length * 0.9)] * 10) / 10 : 0,
    centroidHz: centDen > 0 ? Math.round(centNum / centDen) : 0,
    tiltDb: Math.round(10 * Math.log10((highEnergy + 1e-12) / (lowEnergy + 1e-12)) * 100) / 100,
    hnrProxy: hnrCount > 0 ? Math.round((hnrSum / hnrCount) * 1000) / 1000 : 0,
    mfcc,
  };
}

function mfccDistance(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = a[i] - b[i];
    s += d * d;
  }
  return Math.round(Math.sqrt(s) * 100) / 100;
}

function medianFinite(vals: number[]): number | null {
  const clean = vals.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
}

/**
 * Splits a full speaker track [0, totalDurSec] into contiguous 20–30s windows with ZERO gaps.
 * For any track >= 40s, every window is guaranteed strictly between 20.0s and 30.0s.
 */
export function buildContiguousTrackWindows(
  totalDurSec: number
): Array<{ windowIndex: number; label: string; startSec: number; endSec: number }> {
  if (!Number.isFinite(totalDurSec) || totalDurSec <= 0) {
    return [{ windowIndex: 0, label: "win_0", startSec: 0, endSec: 0 }];
  }
  if (totalDurSec <= 30) {
    return [{ windowIndex: 0, label: "win_0", startSec: 0, endSec: Math.round(totalDurSec * 100) / 100 }];
  }
  let count: number;
  if (totalDurSec < 40) {
    count = 2;
  } else {
    const minCount = Math.ceil(totalDurSec / 30);
    const maxCount = Math.floor(totalDurSec / 20);
    count = Math.max(minCount, Math.min(maxCount, Math.round(totalDurSec / 25)));
  }
  const winLen = totalDurSec / count;
  const out: Array<{ windowIndex: number; label: string; startSec: number; endSec: number }> = [];
  for (let i = 0; i < count; i++) {
    const s = Math.round(i * winLen * 100) / 100;
    const e = i === count - 1 ? Math.round(totalDurSec * 100) / 100 : Math.round((i + 1) * winLen * 100) / 100;
    out.push({ windowIndex: i, label: `win_${i}`, startSec: s, endSec: e });
  }
  return out;
}

/**
 * Computes per-turn acoustic deviation relative to a speaker's OWN median across their turns:
 *   1. Pitch (F0) deviates >= 3.0 semitones from speaker median F0
 *   2. Pre-leveling loudness (lufsBefore) deviates >= 3.0 dB from speaker median lufsBefore
 *   3. Timbre (MFCC Euclidean distance to speaker mean MFCC) >= 1.6x speaker median MFCC distance
 *
 * If at least 2 of 3 conditions trigger -> listenFlag = true («🎧 послушать» warning, NEVER a hard failure).
 */
export function analyzeSpeakerTurnAcousticsAndOutliers(params: {
  clips: Array<{
    turnId: string;
    globalIndex?: number;
    rawPcm: Buffer;
    lufsBefore?: number | null;
  }>;
  gender: "male" | "female";
  /** Optional indices (subset of clips) to use exclusively as the speaker baseline (used during selective regen) */
  baselineMask?: boolean[];
}): {
  medianF0Hz: number;
  medianLufsBefore: number | null;
  medianMfccDist: number;
  meanMfcc: number[];
  perTurn: SpeakerTurnOutlierResult[];
} {
  const { clips, gender, baselineMask } = params;
  if (!clips || clips.length === 0) {
    return {
      medianF0Hz: 0,
      medianLufsBefore: null,
      medianMfccDist: 0,
      meanMfcc: [],
      perTurn: [],
    };
  }

  const perClipRaw = clips.map((c) => {
    const durSec = c.rawPcm.length / PCM_BYTES_PER_SEC;
    const ac =
      c.rawPcm.length > 0
        ? analyzeVoiceLockSegmentAcoustics(c.rawPcm, gender, c.turnId, 0, durSec)
        : null;
    let lufs: number | null =
      typeof c.lufsBefore === "number" && Number.isFinite(c.lufsBefore) ? c.lufsBefore : null;
    if (lufs === null && c.rawPcm.length > 0) {
      const measured = measureIntegratedLufsPcm(c.rawPcm, PCM_SAMPLE_RATE);
      lufs = Number.isFinite(measured) && measured > -70 ? Math.round(measured * 100) / 100 : null;
    }
    return {
      turnId: c.turnId,
      globalIndex: c.globalIndex,
      f0MedHz: ac?.f0MedHz ?? 0,
      lufsBefore: lufs,
      mfcc: ac?.mfcc ?? [],
    };
  });

  const isBaselineIdx = (idx: number) =>
    !baselineMask || baselineMask.length !== clips.length ? true : Boolean(baselineMask[idx]);

  const baseIndices = perClipRaw
    .map((_, idx) => idx)
    .filter((idx) => isBaselineIdx(idx));
  const refIndices = baseIndices.length >= 2 ? baseIndices : perClipRaw.map((_, idx) => idx);

  const medianF0Hz =
    Math.round(
      medianPos(refIndices.map((idx) => perClipRaw[idx].f0MedHz).filter((v) => v > 0)) * 10
    ) / 10;

  const validLufs = refIndices
    .map((idx) => perClipRaw[idx].lufsBefore)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > -70);
  const rawMedianLufs = medianFinite(validLufs);
  const medianLufsBefore =
    rawMedianLufs !== null ? Math.round(rawMedianLufs * 100) / 100 : null;

  const mfccDim = N_MFCC - 1;
  const meanMfccAcc = new Float64Array(mfccDim);
  let validMfccCount = 0;
  for (const idx of refIndices) {
    const vec = perClipRaw[idx].mfcc;
    if (vec.length >= mfccDim && vec.some((v) => v !== 0)) {
      for (let d = 0; d < mfccDim; d++) meanMfccAcc[d] += vec[d];
      validMfccCount++;
    }
  }
  const meanMfcc: number[] = [];
  if (validMfccCount > 0) {
    for (let d = 0; d < mfccDim; d++) meanMfcc.push(meanMfccAcc[d] / validMfccCount);
  }

  const allMfccDists = perClipRaw.map((item) =>
    meanMfcc.length > 0 && item.mfcc.length >= mfccDim && item.mfcc.some((v) => v !== 0)
      ? mfccDistance(item.mfcc, meanMfcc)
      : 0
  );
  const refMfccDists = refIndices
    .map((idx) => allMfccDists[idx])
    .filter((v) => Number.isFinite(v) && v > 0);
  const medianMfccDist = Math.round((medianFinite(refMfccDists) ?? 0) * 100) / 100;

  const perTurn: SpeakerTurnOutlierResult[] = perClipRaw.map((item, idx) => {
    const pitchSigned =
      item.f0MedHz > 0 && medianF0Hz > 0
        ? 12 * Math.log2(item.f0MedHz / medianF0Hz)
        : 0;
    const pitchDeltaSemitones = Math.round(Math.abs(pitchSigned) * 100) / 100;
    const pitchOutlier = item.f0MedHz > 0 && medianF0Hz > 0 && pitchDeltaSemitones >= 3.0;

    const lufsSigned =
      item.lufsBefore !== null && medianLufsBefore !== null
        ? item.lufsBefore - medianLufsBefore
        : 0;
    const lufsDeltaDb = Math.round(Math.abs(lufsSigned) * 100) / 100;
    const lufsOutlier =
      item.lufsBefore !== null && medianLufsBefore !== null && lufsDeltaDb >= 3.0;

    const mfccDist = allMfccDists[idx];
    const mfccRatio =
      medianMfccDist > 0 && mfccDist > 0
        ? Math.round((mfccDist / medianMfccDist) * 100) / 100
        : 0;
    const mfccOutlier = medianMfccDist > 0 && mfccRatio >= 1.6;

    const listenReasons: string[] = [];
    if (pitchOutlier) {
      listenReasons.push(
        `высота ${pitchSigned >= 0 ? "+" : ""}${pitchSigned.toFixed(1)} пт (${item.f0MedHz.toFixed(0)} Гц vs медиана ${medianF0Hz.toFixed(0)} Гц)`
      );
    }
    if (lufsOutlier) {
      listenReasons.push(
        `громкость ${lufsSigned >= 0 ? "+" : ""}${lufsSigned.toFixed(1)} дБ (${item.lufsBefore!.toFixed(1)} vs медиана ${medianLufsBefore!.toFixed(1)} LUFS)`
      );
    }
    if (mfccOutlier) {
      listenReasons.push(
        `тембр MFCC ${mfccRatio.toFixed(2)}× от медианы (${mfccDist.toFixed(1)} vs ${medianMfccDist.toFixed(1)})`
      );
    }

    const outlierCriteriaCount =
      (pitchOutlier ? 1 : 0) + (lufsOutlier ? 1 : 0) + (mfccOutlier ? 1 : 0);
    const listenFlag = outlierCriteriaCount >= 2;

    return {
      turnId: item.turnId,
      globalIndex: item.globalIndex,
      listenFlag,
      listenReasons,
      metrics: {
        f0MedHz: item.f0MedHz,
        medianF0Hz,
        pitchDeltaSemitones,
        lufsBefore: item.lufsBefore,
        medianLufsBefore,
        lufsDeltaDb,
        mfccDist,
        medianMfccDist,
        mfccRatio,
        outlierCriteriaCount,
      },
    };
  });

  return {
    medianF0Hz,
    medianLufsBefore,
    medianMfccDist,
    meanMfcc,
    perTurn,
  };
}

function extractPcmWindowSec(pcm: Buffer, startSec: number, endSec: number): Buffer {
  const totalSamples = Math.floor(pcm.length / 2);
  const s0 = Math.max(0, Math.min(totalSamples, Math.floor(startSec * PCM_SAMPLE_RATE)));
  const s1 = Math.max(s0, Math.min(totalSamples, Math.floor(endSec * PCM_SAMPLE_RATE)));
  return Buffer.from(pcm.subarray(s0 * 2, s1 * 2));
}

// =========================================================================
// WHOLE-SPEAKER VOICE LOCK CACHE (COMPLETELY SEPARATE FROM SUB-BLOCK CACHE)
// =========================================================================

export function computeVoiceLockSpeakerCacheHash(params: {
  voiceId: string;
  voiceType: SpeakerVoiceType;
  identityVersion: string;
  model: string;
  parts: Array<{ turnId: string; text: string; style: string }>;
  pronunciationDictionary?: ReadonlyArray<Partial<PronunciationDictionaryEntry>> | null;
  pipelineVersion?: string;
}): string {
  const cleanDict = normalizePronunciationDictionary(params.pronunciationDictionary || []);
  const payload = {
    cacheNamespace: "voice_lock_full_speaker_track",
    pipelineVersion: params.pipelineVersion || currentVoiceLockPipelineVersion(),
    voiceId: String(params.voiceId || "").trim(),
    voiceType: params.voiceType,
    identityVersion: String(params.identityVersion || "").trim(),
    model: params.model,
    pronunciationDictionary: cleanDict,
    parts: params.parts.map((p) => ({
      turnId: p.turnId,
      text: p.text,
      style: p.style,
    })),
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 28);
}

interface CachedVoiceLockSpeakerTrack {
  v: 1;
  pipelineVersion: string;
  cacheKey: string;
  voiceId: string;
  voiceType: SpeakerVoiceType;
  identityVersion: string;
  model: string;
  savedAt: string;
  rawPcmBase64: string;
  clipsBase64: string[];
  turnDetails: VoiceLockTurnAlignmentDetail[];
  acoustics: VoiceLockSpeakerTrackReport["acoustics"];
  identityQa: VoiceLockIdentityQaResult;
}

function loadCachedVoiceLockSpeakerTrack(
  cacheKey: string,
  expectedCount: number,
  expectedVoiceId: string,
  expectedIdentityVersion: string
): CachedVoiceLockSpeakerTrack | null {
  try {
    const filePath = path.join(VOICE_LOCK_CACHE_DIR, `${cacheKey}.json`);
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<CachedVoiceLockSpeakerTrack>;
    if (
      parsed?.v !== 1 ||
      parsed.pipelineVersion !== currentVoiceLockPipelineVersion() ||
      parsed.cacheKey !== cacheKey ||
      parsed.voiceId !== expectedVoiceId ||
      parsed.identityVersion !== expectedIdentityVersion ||
      !parsed.identityQa?.passed ||
      !Array.isArray(parsed.clipsBase64) ||
      parsed.clipsBase64.length !== expectedCount ||
      !Array.isArray(parsed.turnDetails) ||
      parsed.turnDetails.length !== expectedCount ||
      typeof parsed.rawPcmBase64 !== "string"
    ) {
      return null;
    }
    return parsed as CachedVoiceLockSpeakerTrack;
  } catch {
    return null;
  }
}

function saveCachedVoiceLockSpeakerTrack(entry: CachedVoiceLockSpeakerTrack): boolean {
  try {
    if (!entry.identityQa?.passed) return false;
    ensureVoiceLockCacheDir();
    const filePath = path.join(VOICE_LOCK_CACHE_DIR, `${entry.cacheKey}.json`);
    fs.writeFileSync(filePath, JSON.stringify(entry), "utf8");
    return true;
  } catch {
    return false;
  }
}

// =========================================================================
// WHOLE-SPEAKER ALIGNMENT (gemini-4-hydrogen)
// =========================================================================

async function alignWholeSpeakerTrackWithHydrogen(
  ai: GoogleGenAI,
  params: {
    rawPcm: Buffer;
    speaker: ResolvedBatchSpeaker;
    turns: Array<{
      turnId: string;
      globalIndex: number;
      text: string;
      style: string;
    }>;
    fakeFault?: VoiceLockFakeFault | null;
  }
): Promise<{
  clips: Array<SlicedTurnClip | null>;
  rows: Array<{
    turnId: string;
    index: number;
    startSec: number;
    endSec: number;
    spokenText: string;
    found: boolean;
    confidence: number;
    boundarySnapped: boolean;
    boundaryIssue?: string;
  }>;
  usedApiCall: boolean;
  wallTimeMs: number;
  error?: string;
  lostAudioGaps: LostAudioGapReport[];
}> {
  const t0 = Date.now();
  const { rawPcm, speaker, turns, fakeFault } = params;
  const totalSamples = Math.floor(rawPcm.length / 2);
  const totalDurationSec = totalSamples / PCM_SAMPLE_RATE;
  const gender = speaker.gender || "male";
  const silenceMinMs = 120;
  const snapToleranceSec = 0.6;

  const silenceCandidates = detectSilenceRuns(rawPcm, {
    frameMs: 10,
    minSilenceMs: silenceMinMs,
  });

  // Fake mode for automated tests (DUBBING_FAKE_TTS=1)
  if (isFakeDubbingTtsEnabled()) {
    if (fakeFault?.failAlignmentForSpeaker) {
      return {
        clips: turns.map(() => null),
        rows: turns.map((t, idx) => ({
          turnId: t.turnId,
          index: idx,
          startSec: 0,
          endSec: 0,
          spokenText: "",
          found: false,
          confidence: 0,
          boundarySnapped: false,
          boundaryIssue: `simulated_alignment_failure (speaker ${speaker.speakerId})`,
        })),
        usedApiCall: false,
        wallTimeMs: Date.now() - t0,
        error: `Simulated alignment failure for ${speaker.speakerName}`,
        lostAudioGaps: [],
      };
    }

    const vad = sliceBatchPcmByVad(
      rawPcm,
      turns.map((t) => t.text),
      { minSilenceMs: silenceMinMs }
    );

    if (vad.clips.length !== turns.length) {
      return {
        clips: turns.map(() => null),
        rows: turns.map((t, idx) => ({
          turnId: t.turnId,
          index: idx,
          startSec: 0,
          endSec: 0,
          spokenText: "",
          found: false,
          confidence: 0,
          boundarySnapped: false,
          boundaryIssue: `vad_pause_mismatch (${vad.clips.length}/${turns.length})`,
        })),
        usedApiCall: false,
        wallTimeMs: Date.now() - t0,
        error: `Fake alignment could not slice all ${turns.length} turns`,
        lostAudioGaps: [],
      };
    }

    const clips: Array<SlicedTurnClip | null> = [];
    const rows: Array<{
      turnId: string;
      index: number;
      startSec: number;
      endSec: number;
      spokenText: string;
      found: boolean;
      confidence: number;
      boundarySnapped: boolean;
      boundaryIssue?: string;
    }> = [];

    for (let i = 0; i < turns.length; i++) {
      if (fakeFault?.failTurnIndex === i) {
        clips.push(null);
        rows.push({
          turnId: turns[i].turnId,
          index: i,
          startSec: 0,
          endSec: 0,
          spokenText: "",
          found: false,
          confidence: 0,
          boundarySnapped: false,
          boundaryIssue: `simulated_missing_turn (${turns[i].turnId})`,
        });
        continue;
      }
      const c = vad.clips[i];
      let clipPcm = c.pcm;
      let clipEndMs = c.endMs;
      const truncFrac = fakeFault?.truncateLastFractionByTurnIndex?.[i];
      if (typeof truncFrac === "number" && truncFrac > 0 && truncFrac < 0.9) {
        const keepBytes = Math.max(
          Math.round(0.3 * PCM_BYTES_PER_SEC),
          Math.floor((clipPcm.length * (1 - truncFrac)) / 2) * 2
        );
        clipPcm = Buffer.from(clipPcm.subarray(0, Math.min(clipPcm.length, keepBytes)));
        clipEndMs = Math.max(c.startMs + 100, c.startMs + Math.round((clipPcm.length / PCM_BYTES_PER_SEC) * 1000));
      }
      const cleanSpoken = turns[i].text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      clips.push({
        ...c,
        pcm: clipPcm,
        endMs: clipEndMs,
        durationSec: Math.round((clipPcm.length / PCM_BYTES_PER_SEC) * 100) / 100,
        method: "transcribe_aligned",
        spokenText: cleanSpoken,
        detectedVoice: gender,
        boundarySnapped: true,
      });
      rows.push({
        turnId: turns[i].turnId,
        index: i,
        startSec: Math.round((c.startMs / 1000) * 1000) / 1000,
        endSec: Math.round((clipEndMs / 1000) * 1000) / 1000,
        spokenText: cleanSpoken,
        found: true,
        confidence: 0.99,
        boundarySnapped: true,
      });
    }

    return {
      clips,
      rows,
      usedApiCall: false,
      wallTimeMs: Date.now() - t0,
      lostAudioGaps: [],
    };
  }

  // Live Gemini 4 Hydrogen alignment (1 call for the whole speaker track)
  const rawWavSizeBytes = rawPcm.length + 44;
  // Use 16kHz WAV for Hydrogen upload when 24kHz WAV > 10MB to keep inlineData compact & reliable;
  // slicing ALWAYS uses full-resolution 24kHz rawPcm!
  const uploadWav =
    rawWavSizeBytes > 10 * 1024 * 1024 ? buildCompact16kWavFromPcm24k(rawPcm) : buildWav24k(rawPcm);

  const turnListText = turns
    .map((t, i) => {
      const cleanBody = t.text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const laughNote = /<\s*laugh\s*>/i.test(t.text) ? " (ends with laughter)" : "";
      return `${i} | ${t.turnId} | ${cleanBody}${laughNote}`;
    })
    .join("\n");

  const silenceSummary =
    silenceCandidates.length > 0
      ? silenceCandidates
          .slice(0, 250)
          .map(
            (s) =>
              `${(s.startMs / 1000).toFixed(2)}–${(s.endMs / 1000).toFixed(2)}s (${s.durationMs}ms)`
          )
          .join(", ")
      : "none detected";

  const prompt = `Listen carefully to this ${totalDurationSec.toFixed(2)}-second single-speaker Uzbek audio track spoken by ${speaker.speakerName} (${gender}).
Align ALL ${turns.length} scripted lines below in exact ascending order.

DETECTED PCM SILENCE PAUSES (>= ${silenceMinMs}ms):
${silenceSummary}

STRICT RULES:
- Return every index from 0 to ${turns.length - 1} once in ascending order with its exact turnId.
- startSec and endSec are decimal seconds within [0.00, ${totalDurationSec.toFixed(2)}], covering the complete utterance without cutting off the first or last word.
- Snap inter-turn boundaries to real silence pauses from the list above whenever a pause separates two turns.
- If a line is marked "(ends with laughter)", include the laughter inside that line's [startSec, endSec], and start the NEXT line strictly at its first spoken word (do NOT include the silence gap after laughter in either line).
- Timestamps MUST be strictly non-overlapping and monotonically ascending: next startSec >= previous endSec.
- spokenText MUST transcribe VERBATIM what was actually spoken in Uzbek in that interval.
- confidence is a number in [0.0, 1.0] expressing alignment certainty.
- If a scripted line is completely missing/skipped in the audio, set found=false, startSec=0, endSec=0, spokenText="", confidence=0.

SCRIPTED LINES (index | turnId | expected Uzbek text):
${turnListText}`;

  const alignmentModel = DUBBING_MODELS_CONFIG.audioAlignmentModel; // gemini-4-hydrogen
  const response = await ai.models.generateContent({
    model: alignmentModel,
    contents: [
      {
        role: "user",
        parts: [
          {
            inlineData: {
              mimeType: "audio/wav",
              data: uploadWav.toString("base64"),
            },
          },
          { text: prompt },
        ],
      },
    ],
    config: {
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      maxOutputTokens: 16384,
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          turns: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                index: { type: Type.INTEGER },
                turnId: { type: Type.STRING },
                startSec: { type: Type.NUMBER },
                endSec: { type: Type.NUMBER },
                spokenText: { type: Type.STRING },
                found: { type: Type.BOOLEAN },
                confidence: { type: Type.NUMBER },
              },
              required: ["index", "turnId", "startSec", "endSec", "spokenText", "found", "confidence"],
            },
          },
        },
        required: ["turns"],
      },
    },
  });

  const rawText = String(response.text || "").trim();
  const segMap = new Map<number, ParsedAlignmentRow>();
  const confMap = new Map<number, number>();
  let parseError: string | undefined;

  try {
    const unfenced = rawText
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    const parsed = JSON.parse(unfenced);
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.turns) ? parsed.turns : [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      let idx = typeof item.index === "number" ? Math.trunc(item.index) : parseInt(String(item.index), 10);
      if (!Number.isFinite(idx) || idx < 0 || idx >= turns.length) {
        // fallback lookup by turnId
        const byId = turns.findIndex((t) => t.turnId === String(item.turnId || ""));
        if (byId >= 0) idx = byId;
      }
      if (!Number.isFinite(idx) || idx < 0 || idx >= turns.length) continue;
      const s0 = Number(item.startSec);
      const s1 = Number(item.endSec);
      if (!Number.isFinite(s0) || !Number.isFinite(s1)) continue;
      const found = Boolean(item.found) && s1 > s0;
      const spokenText = String(item.spokenText || "").trim();
      const conf = Number.isFinite(Number(item.confidence))
        ? Math.max(0, Math.min(1, Number(item.confidence)))
        : found
          ? 0.85
          : 0;
      segMap.set(idx, {
        startSec: s0,
        endSec: s1,
        found,
        voice: gender,
        spokenText,
      });
      confMap.set(idx, conf);
    }
    if (segMap.size === 0) {
      parseError = `hydrogen_alignment_empty (${rawText.slice(0, 120)})`;
    }
  } catch (err: any) {
    parseError = `hydrogen_alignment_json_error: ${err?.message || err}`;
  }

  const expectedForSlicer = turns.map((t, i) => ({
    index: i,
    speaker: speaker.speakerName,
    text: t.text,
    gender,
  }));

  const sliced = slicePcmByAlignmentSegments(rawPcm, expectedForSlicer, segMap, {
    silenceCandidates,
    silenceMinMs,
    snapToleranceSec,
    extendEndToSilenceMs: 150,
    turnIds: turns.map((t) => t.turnId),
  });

  const rows = turns.map((t, i) => {
    const alignInfo = sliced.turnAlignments[i];
    return {
      turnId: t.turnId,
      index: i,
      startSec: alignInfo?.startSec ?? 0,
      endSec: alignInfo?.endSec ?? 0,
      spokenText: alignInfo?.spokenText ?? "",
      found: Boolean(alignInfo?.found),
      confidence: confMap.get(i) ?? (alignInfo?.found ? 0.8 : 0),
      boundarySnapped: Boolean(alignInfo?.boundarySnapped),
      boundaryIssue: alignInfo?.boundaryIssue,
    };
  });

  return {
    clips: sliced.clips,
    rows,
    usedApiCall: true,
    wallTimeMs: Date.now() - t0,
    error: parseError,
    lostAudioGaps: sliced.lostAudioGaps,
  };
}

// =========================================================================
// PART 2: BATCHED HYDROGEN RE-TRANSCRIPTION OF SUSPECT SHORT / FAST CLIPS
// - Triggered for any Voice Lock clip with ratio < 0.65 OR > 7.5 syl/s
// - Single gemini-4-hydrogen call per track: all suspect sliced clips concatenated
//   with exact 0.5 s silence between them.
// - Missing last 2 expected words OR < 75% word match -> qa="failed" «вероятно обрезано»
//   ONLY on that turn. Complete text -> warning «быстрая речь».
// =========================================================================

export async function verifySuspectTruncatedClipsWithHydrogen(
  ai: GoogleGenAI,
  params: {
    speaker: ResolvedBatchSpeaker;
    turns: Array<{
      turnIndex: number;
      turnId: string;
      expectedText: string;
      pcm: Buffer;
      found: boolean;
      method: string;
    }>;
    fakeFault?: VoiceLockFakeFault | null;
  }
): Promise<{
  verdicts: Map<number, ClipRetranscriptionVerdict>;
  usedApiCall: boolean;
  suspectCount: number;
  combinedDurationSec: number;
}> {
  const { speaker, turns, fakeFault } = params;
  const verdicts = new Map<number, ClipRetranscriptionVerdict>();

  const suspects: Array<{
    turnIndex: number;
    turnId: string;
    expectedText: string;
    cleanText: string;
    pcm: Buffer;
    actualSec: number;
    expectedSec: number;
    turnRatio: number;
    syllablesPerSec: number;
  }> = [];

  for (const t of turns) {
    if (!t.found || t.method === "missing_turn" || t.pcm.length <= 0) continue;
    const cleanText = stripLegacyPauseArtifacts(t.expectedText);
    const syl = Math.max(1, countSyllables(cleanText));
    const expectedSec = Math.max(0.35, syl / 4.8);
    const actualSec = t.pcm.length / PCM_BYTES_PER_SEC;
    const turnRatio = actualSec / expectedSec;
    const syllablesPerSec = actualSec > 0 ? Math.round((syl / actualSec) * 100) / 100 : 999;

    const isSuspect = (syl > 4 && turnRatio < 0.65) || syllablesPerSec > 7.5;
    if (isSuspect) {
      suspects.push({
        turnIndex: t.turnIndex,
        turnId: t.turnId,
        expectedText: t.expectedText,
        cleanText,
        pcm: t.pcm,
        actualSec,
        expectedSec,
        turnRatio,
        syllablesPerSec,
      });
    }
  }

  if (suspects.length === 0) {
    return { verdicts, usedApiCall: false, suspectCount: 0, combinedDurationSec: 0 };
  }

  // Concatenate ALL suspect sliced clips with exact 0.5 s silence between them
  const silenceHalfSec = Buffer.alloc(Math.round(0.5 * PCM_SAMPLE_RATE) * 2, 0);
  const parts: Buffer[] = [];
  const intervals: Array<{ idx: number; turnIndex: number; turnId: string; startSec: number; endSec: number }> = [];
  let cursorSec = 0;

  for (let k = 0; k < suspects.length; k++) {
    if (k > 0) {
      parts.push(silenceHalfSec);
      cursorSec += 0.5;
    }
    const s = suspects[k];
    const clipStart = cursorSec;
    const clipEnd = clipStart + s.actualSec;
    parts.push(s.pcm);
    intervals.push({
      idx: k,
      turnIndex: s.turnIndex,
      turnId: s.turnId,
      startSec: Math.round(clipStart * 100) / 100,
      endSec: Math.round(clipEnd * 100) / 100,
    });
    cursorSec = clipEnd;
  }

  const combinedPcm = Buffer.concat(parts);
  const combinedDurationSec = Math.round((combinedPcm.length / PCM_BYTES_PER_SEC) * 100) / 100;

  // Offline deterministic test mode (DUBBING_FAKE_TTS=1)
  if (isFakeDubbingTtsEnabled()) {
    for (const s of suspects) {
      let heardText = s.cleanText;
      const override = fakeFault?.retranscribeOverrideByTurnIndex?.[s.turnIndex];
      const truncFrac = fakeFault?.truncateLastFractionByTurnIndex?.[s.turnIndex];
      if (typeof override === "string") {
        heardText = override;
      } else if (typeof truncFrac === "number" && truncFrac > 0 && truncFrac < 0.9) {
        const words = tokenizeForQa(s.cleanText);
        const keepCount = Math.max(1, Math.floor(words.length * (1 - truncFrac)));
        heardText = words.slice(0, keepCount).join(" ");
      }
      const evalRes = evaluateClipCompleteness(s.expectedText, heardText);
      const reasonRu = evalRes.complete
        ? undefined
        : `вероятно обрезано (совпало ${Math.round(evalRes.wordMatchRatio * 100)}% слов${
            !evalRes.lastTwoWordsOk ? ", отсутствуют последние 2 слова" : ""
          }; расшифровка клипа: «${heardText}»)`;
      verdicts.set(s.turnIndex, {
        turnIndex: s.turnIndex,
        turnId: s.turnId,
        expectedText: s.expectedText,
        heardText,
        wordMatchRatio: evalRes.wordMatchRatio,
        lastTwoWordsOk: evalRes.lastTwoWordsOk,
        complete: evalRes.complete,
        syllablesPerSec: s.syllablesPerSec,
        turnRatio: Math.round(s.turnRatio * 100) / 100,
        reasonRu,
      });
    }
    return { verdicts, usedApiCall: false, suspectCount: suspects.length, combinedDurationSec };
  }

  // Live mode: EXACTLY ONE gemini-4-hydrogen call for all suspect clips on this track
  const uploadWav =
    combinedPcm.length + 44 > 10 * 1024 * 1024
      ? buildCompact16kWavFromPcm24k(combinedPcm)
      : buildWav24k(combinedPcm);

  const clipListSpec = intervals
    .map(
      (iv) =>
        `${iv.idx} | ${iv.turnId} | ${iv.startSec.toFixed(2)}s–${iv.endSec.toFixed(2)}s`
    )
    .join("\n");

  const prompt = `You are a strict forensic Uzbek speech transcription auditor.
This ${combinedDurationSec.toFixed(2)}-second audio file contains ${suspects.length} separate sliced clips of speaker "${speaker.speakerName}", placed back-to-back with 0.50 seconds of silence between consecutive clips.

CLIPS (idx | turnId | interval):
${clipListSpec}

STRICT RULES:
- For each clip idx from 0 to ${suspects.length - 1}, transcribe VERBATIM in Uzbek Latin script ONLY the words physically spoken and audible inside that exact interval.
- NEVER guess, autocomplete, or fill in words that are cut off or missing at the end of a clip. If a clip stops mid-sentence or mid-word, stop transcribing right where the audio ends.
- Return JSON with array "clips" containing { idx, turnId, heardText } for every clip.`;

  const heardByIdx = new Map<number, string>();
  try {
    const response = await ai.models.generateContent({
      model: DUBBING_MODELS_CONFIG.audioAlignmentModel, // gemini-4-hydrogen
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                mimeType: "audio/wav",
                data: uploadWav.toString("base64"),
              },
            },
            { text: prompt },
          ],
        },
      ],
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            clips: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  idx: { type: Type.INTEGER },
                  turnId: { type: Type.STRING },
                  heardText: { type: Type.STRING },
                },
                required: ["idx", "turnId", "heardText"],
              },
            },
          },
          required: ["clips"],
        },
      },
    });

    const rawText = String(response.text || "").trim();
    const unfenced = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const parsed = JSON.parse(unfenced);
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.clips) ? parsed.clips : [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const idx = typeof item.idx === "number" ? Math.trunc(item.idx) : parseInt(String(item.idx), 10);
      if (Number.isFinite(idx) && idx >= 0 && idx < suspects.length) {
        heardByIdx.set(idx, String(item.heardText || "").trim());
      }
    }
  } catch (err: any) {
    console.warn("[verifySuspectTruncatedClipsWithHydrogen] Hydrogen call failed:", err?.message || err);
  }

  for (let k = 0; k < suspects.length; k++) {
    const s = suspects[k];
    const heardText = heardByIdx.get(k) ?? "";
    const evalRes = evaluateClipCompleteness(s.expectedText, heardText);
    const reasonRu = evalRes.complete
      ? undefined
      : `вероятно обрезано (совпало ${Math.round(evalRes.wordMatchRatio * 100)}% слов${
          !evalRes.lastTwoWordsOk ? ", отсутствуют последние 2 слова" : ""
        }; расшифровка клипа: «${heardText || "пусто"}»)`;
    verdicts.set(s.turnIndex, {
      turnIndex: s.turnIndex,
      turnId: s.turnId,
      expectedText: s.expectedText,
      heardText,
      wordMatchRatio: evalRes.wordMatchRatio,
      lastTwoWordsOk: evalRes.lastTwoWordsOk,
      complete: evalRes.complete,
      syllablesPerSec: s.syllablesPerSec,
      turnRatio: Math.round(s.turnRatio * 100) / 100,
      reasonRu,
    });
  }

  return { verdicts, usedApiCall: true, suspectCount: suspects.length, combinedDurationSec };
}

// =========================================================================
// VOICE IDENTITY QA (gemini-4-hydrogen: sample_audio vs ALL contiguous 20-30s windows)
// =========================================================================

async function runVoiceIdentityQaWithHydrogen(
  ai: GoogleGenAI,
  params: {
    speaker: ResolvedBatchSpeaker;
    validatedVoice: ValidatedStoredVoiceInfo;
    rawPcm: Buffer;
    fakeFault?: VoiceLockFakeFault | null;
  }
): Promise<{
  identityQa: VoiceLockIdentityQaResult;
  acoustics: VoiceLockSpeakerTrackReport["acoustics"];
  wallTimeMs: number;
}> {
  const t0 = Date.now();
  const { speaker, validatedVoice, rawPcm, fakeFault } = params;
  const gender = speaker.gender || "male";
  const totalDurSec = rawPcm.length / PCM_BYTES_PER_SEC;

  // Build contiguous 20-30s windows across the ENTIRE speaker track with ZERO gaps
  const windowSpecs = buildContiguousTrackWindows(totalDurSec);
  const windowPcms: Buffer[] = [];
  const windowAcoustics: VoiceLockAcousticsSegment[] = [];

  for (const w of windowSpecs) {
    const segPcm = extractPcmWindowSec(rawPcm, w.startSec, w.endSec);
    windowPcms.push(segPcm);
    windowAcoustics.push(
      analyzeVoiceLockSegmentAcoustics(segPcm, gender, w.label, w.startSec, w.endSec)
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  // Keep beginning / middle / end summary windows for UI & backwards-compatible reports
  const firstWin = windowAcoustics[0];
  const midWin = windowAcoustics[Math.floor(windowAcoustics.length / 2)];
  const lastWin = windowAcoustics[windowAcoustics.length - 1];

  const begAc: VoiceLockAcousticsSegment = { ...firstWin, label: "beginning" };
  const midAc: VoiceLockAcousticsSegment = { ...midWin, label: "middle" };
  const endAc: VoiceLockAcousticsSegment = { ...lastWin, label: "end" };

  const acoustics: VoiceLockSpeakerTrackReport["acoustics"] = {
    beginning: begAc,
    middle: midAc,
    end: endAc,
    windows: windowAcoustics,
    mfccDistBegMid: mfccDistance(begAc.mfcc, midAc.mfcc),
    mfccDistBegEnd: mfccDistance(begAc.mfcc, endAc.mfcc),
    mfccDistMidEnd: mfccDistance(midAc.mfcc, endAc.mfcc),
  };

  if (isFakeDubbingTtsEnabled()) {
    const failed = Boolean(fakeFault?.failIdentityQa);
    const ov = fakeFault?.overrideIdentityQa || {};
    const sameSpeakerBeginning = ov.sameSpeakerBeginning ?? !failed;
    const sameSpeakerMiddle = ov.sameSpeakerMiddle ?? !failed;
    const sameSpeakerEnd = ov.sameSpeakerEnd ?? !failed;
    const driftDetected = ov.driftDetected ?? failed;
    const windowResults: VoiceLockIdentityWindowResult[] = windowSpecs.map((w) => ({
      windowIndex: w.windowIndex,
      startSec: w.startSec,
      endSec: w.endSec,
      sameSpeaker: !failed,
      ...(failed ? { issueRu: "Тестовый дрейф голоса" } : {}),
    }));
    const passed =
      sameSpeakerBeginning && sameSpeakerMiddle && sameSpeakerEnd && !driftDetected;
    return {
      identityQa: {
        sameSpeakerBeginning,
        sameSpeakerMiddle,
        sameSpeakerEnd,
        driftDetected,
        confidence: ov.confidence ?? (passed ? 0.96 : 0.35),
        explanationRu:
          ov.explanationRu ??
          (passed
            ? `Тестовая проверка идентичности пройдена по всем ${windowSpecs.length} окнам трека (${speaker.voiceId}).`
            : `Обнаружен дрейф/смена голоса в тестовом режиме (${speaker.voiceId}).`),
        passed,
        usedApiCall: false,
        windowsChecked: windowSpecs.length,
        windowResults,
      },
      acoustics,
      wallTimeMs: Date.now() - t0,
    };
  }

  // Decode sample_audio from ai.voices.get(voiceId) (reference voice comparison)
  let sampleWav16k: Buffer | null = null;
  if (validatedVoice.sampleAudioBytes && validatedVoice.sampleAudioBytes.length > 0) {
    const samplePcm24k = decodeAudioBytesToPcm24kMono(
      validatedVoice.sampleAudioBytes,
      validatedVoice.sampleAudioMimeType
    );
    sampleWav16k = buildCompact16kWavFromPcm24k(samplePcm24k);
  }

  const parts: any[] = [];
  if (sampleWav16k) {
    parts.push({ text: "REFERENCE VOICE SAMPLE (stored persistent voice sample_audio):" });
    parts.push({ inlineData: { mimeType: "audio/wav", data: sampleWav16k.toString("base64") } });
  }

  // Send ALL contiguous 20-30s windows covering 0..totalDurSec so no middle section is skipped
  for (let i = 0; i < windowSpecs.length; i++) {
    const w = windowSpecs[i];
    const wav16k = buildCompact16kWavFromPcm24k(windowPcms[i]);
    parts.push({
      text: `WINDOW ${w.windowIndex} (${w.startSec.toFixed(1)}s–${w.endSec.toFixed(1)}s of ${totalDurSec.toFixed(1)}s track):`,
    });
    parts.push({ inlineData: { mimeType: "audio/wav", data: wav16k.toString("base64") } });
  }

  parts.push({
    text: `You are an audio forensic voice-identity verifier for an Uzbek video dubbing track of speaker "${speaker.speakerName}" (${gender}, persistent voiceId=${speaker.voiceId}).
Compare the speaker identity (vocal timbre, resonance, core person identity — NOT normal emotional pitch/energy variation!) across ${
      sampleWav16k
        ? `the REFERENCE VOICE SAMPLE and ALL ${windowSpecs.length} contiguous windows (WINDOW 0..WINDOW ${windowSpecs.length - 1}) covering the entire track with no gaps`
        : `ALL ${windowSpecs.length} contiguous windows (WINDOW 0..WINDOW ${windowSpecs.length - 1}) covering the entire track with no gaps`
    }.

IMPORTANT DISTINCTION:
- Natural emotional inflection (smiling, mild excitement, softer phrasing, curious questioning) is EXPECTED and is STILL THE SAME SPEAKER.
- Flag driftDetected=true or sameSpeaker=false on a window ONLY if the voice noticeably changes into a different person, switches gender, or shifts dramatically into a heavy formal news-announcer / different vocal identity.
- Return an entry in windowResults for EVERY windowIndex from 0 to ${windowSpecs.length - 1}.

Return strictly JSON matching the schema with a concise Russian explanation in explanationRu.`,
  });

  const askJudge = async () => {
    const resp = await ai.models.generateContent({
      model: DUBBING_MODELS_CONFIG.audioAlignmentModel, // gemini-4-hydrogen
      contents: [{ role: "user", parts }],
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            sameSpeakerBeginning: { type: Type.BOOLEAN },
            sameSpeakerMiddle: { type: Type.BOOLEAN },
            sameSpeakerEnd: { type: Type.BOOLEAN },
            driftDetected: { type: Type.BOOLEAN },
            confidence: { type: Type.NUMBER },
            explanationRu: { type: Type.STRING },
            windowResults: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  windowIndex: { type: Type.INTEGER },
                  sameSpeaker: { type: Type.BOOLEAN },
                  issueRu: { type: Type.STRING },
                },
                required: ["windowIndex", "sameSpeaker"],
              },
            },
          },
          required: [
            "sameSpeakerBeginning",
            "sameSpeakerMiddle",
            "sameSpeakerEnd",
            "driftDetected",
            "confidence",
            "explanationRu",
            "windowResults",
          ],
        },
      },
    });
    const rawText = String(resp.text || "{}")
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    return parseIdentityVerdict(JSON.parse(rawText), windowSpecs.length);
  };

  let verdict = await askJudge();
  if (verdict.missingWindows.length > 0) {
    // Судья пропустил часть трека: один повтор, затем пропуск считается провалом
    verdict = await askJudge();
  }
  const {
    sameSpeakerBeginning,
    sameSpeakerMiddle,
    sameSpeakerEnd,
    driftDetected,
    confidence,
    passed,
  } = verdict;
  const explanationRu =
    verdict.missingWindows.length > 0
      ? `Проверены не все отрезки трека (нет ответа по ${verdict.missingWindows.length}). ${verdict.explanationRu}`
      : verdict.explanationRu;

  const windowResults: VoiceLockIdentityWindowResult[] = windowSpecs.map((w) => {
    const found = verdict.windows.get(w.windowIndex);
    const issueRu = found ? found.issueRu : "Отрезок не проверен";
    return {
      windowIndex: w.windowIndex,
      startSec: w.startSec,
      endSec: w.endSec,
      sameSpeaker: found?.sameSpeaker === true,
      ...(issueRu ? { issueRu } : {}),
    };
  });

  return {
    identityQa: {
      sameSpeakerBeginning,
      sameSpeakerMiddle,
      sameSpeakerEnd,
      driftDetected,
      confidence: Math.round(confidence * 100) / 100,
      explanationRu,
      passed,
      usedApiCall: true,
      windowsChecked: windowSpecs.length,
      windowResults,
    },
    acoustics,
    wallTimeMs: Date.now() - t0,
  };
}

// =========================================================================
// MAIN VOICE LOCK ENTRY POINT (`voiceLockMode: "full_speaker_tracks"`)
// =========================================================================

export interface PreparedVoiceLockSpeakerJob {
  speakerId: string;
  speaker: ResolvedBatchSpeaker;
  voiceType: SpeakerVoiceType;
  voiceId: string;
  identityVersion: string;
  validatedVoice: ValidatedStoredVoiceInfo;
  turns: BatchInputTurn[];
  preparedTexts: string[];
  preparedStyles: string[];
  expectedSpeechSec: number;
  estimatedTokens: number;
  cacheKey: string;
}

export interface PreparedVoiceLockPlan {
  rawInputTurns: BatchInputTurn[];
  strictTimeWindow: boolean;
  useDeliveryEmotions: boolean;
  bypassCache: boolean;
  onlySpeakerId?: string;
  jobs: PreparedVoiceLockSpeakerJob[];
}

export function validateVoiceLockDistinctVoices(speakers: ResolvedBatchSpeaker[]): void {
  if (speakers.length < 2) return;

  for (let i = 0; i < speakers.length; i++) {
    for (let j = i + 1; j < speakers.length; j++) {
      const a = speakers[i];
      const b = speakers[j];
      const genderA = a.gender === "female" ? "female" : "male";
      const genderB = b.gender === "female" ? "female" : "male";
      const vidA = String(a.voiceId || "").trim();
      const vidB = String(b.voiceId || "").trim();
      const vtA = resolveEffectiveVoiceType(a);
      const vtB = resolveEffectiveVoiceType(b);
      const validA = (vtA === "prompted" || vtA === "replicated") && isStoredVoiceId(vidA);
      const validB = (vtB === "prompted" || vtB === "replicated") && isStoredVoiceId(vidB);

      const sameVoice = Boolean(vidA && vidB && vidA.toLowerCase() === vidB.toLowerCase());
      const sameGender = genderA === genderB;

      if (sameGender && (sameVoice || !validA || !validB)) {
        if (genderA === "female") {
          throw new Error("Для двух женских ведущих нужен второй постоянный голос");
        }
        throw new Error("Для двух мужских ведущих нужен второй постоянный голос");
      }

      if (sameVoice) {
        throw new Error(
          `Для двух ведущих нужны разные постоянные голоса (сейчас у обоих указан ${vidA}).`
        );
      }
    }
  }
}

export async function validateVoiceLockPreflight(
  ai: GoogleGenAI,
  params: {
    turns: BatchInputTurn[];
    speakerMap: Map<string, ResolvedBatchSpeaker>;
    strictTimeWindow: boolean;
    useDeliveryEmotions?: boolean;
    pronunciationDictionary?: ReadonlyArray<Partial<PronunciationDictionaryEntry>> | null;
    bypassCache?: boolean;
    onlySpeakerId?: string;
  }
): Promise<PreparedVoiceLockPlan> {
  const {
    turns: rawInputTurns,
    speakerMap,
    strictTimeWindow,
    useDeliveryEmotions = true,
    pronunciationDictionary,
    bypassCache = false,
    onlySpeakerId,
  } = params;

  // 1. Validate preconditions: time-aligned script + persistent voice_... speakers ONLY
  if (!strictTimeWindow) {
    throw new Error(
      "Режим Voice Lock (full_speaker_tracks) работает только для сценария с точными таймкодами (time_aligned)."
    );
  }
  if (!Array.isArray(rawInputTurns) || rawInputTurns.length === 0) {
    throw new Error("Список реплик для Voice Lock пуст.");
  }
  const missingTcIdx = rawInputTurns.findIndex(
    (t) => typeof t.startSec !== "number" || !Number.isFinite(t.startSec)
  );
  if (missingTcIdx !== -1) {
    throw new Error(
      `Режим Voice Lock требует таймкод начала (startSec) у каждой реплики (отсутствует у #${missingTcIdx + 1}).`
    );
  }

  // Group turns by speakerId in exact original script order
  const speakerTurnGroups = new Map<string, BatchInputTurn[]>();
  const speakerOrder: string[] = [];
  for (const t of rawInputTurns) {
    const spId = t.speakerId || "HOST_1";
    if (!speakerTurnGroups.has(spId)) {
      speakerTurnGroups.set(spId, []);
      speakerOrder.push(spId);
    }
    speakerTurnGroups.get(spId)!.push(t);
  }

  const targetSpeakerIds = onlySpeakerId
    ? speakerOrder.filter((id) => id === onlySpeakerId)
    : speakerOrder;

  if (onlySpeakerId && targetSpeakerIds.length === 0) {
    throw new Error(
      `Спикер ${onlySpeakerId} не найден в сценарии для перегенерации трека Voice Lock.`
    );
  }

  if (!onlySpeakerId && speakerOrder.length !== 2) {
    throw new Error(
      `Режим Voice Lock (full_speaker_tracks) работает только с 2 постоянными спикерами (найдено спикеров: ${speakerOrder.length}).`
    );
  }

  const targetSpeakers: ResolvedBatchSpeaker[] = [];
  for (const spId of targetSpeakerIds) {
    const sp = speakerMap.get(spId);
    if (!sp) {
      throw new Error(`Не найден профиль голоса для спикера ${spId}.`);
    }
    targetSpeakers.push(sp);
  }

  // Check same-gender / duplicate voice BEFORE any network voice check or TTS call
  validateVoiceLockDistinctVoices(targetSpeakers);

  // Strictly validate EVERY target speaker has persistent voice_... ID (never prebuilt, never fallback)
  for (const sp of targetSpeakers) {
    const vt = resolveEffectiveVoiceType(sp);
    const vid = String(sp.voiceId || "").trim();
    if ((vt !== "prompted" && vt !== "replicated") || !isStoredVoiceId(vid)) {
      throw new Error(
        `Режим Voice Lock требует постоянный сохранённый голос (voice_...) для спикера «${sp.speakerName}» (получено voiceType=${vt}, voiceId="${vid}"). Подмена на Charon/Kore запрещена.`
      );
    }
  }

  // Validate stored voices in parallel so POST /start stays fast (< 2s)
  const validatedList = await Promise.all(
    targetSpeakers.map(async (sp) => {
      const vid = String(sp.voiceId || "").trim();
      const validated = await validateStoredVoiceBeforeTts(ai, sp, { forceFresh: true });
      if (!validated) {
        throw new Error(
          `Не удалось проверить сохранённый голос ${vid} для спикера «${sp.speakerName}».`
        );
      }
      return { speakerId: sp.speakerId, validated };
    })
  );
  const validatedVoicesBySpeaker = new Map<string, ValidatedStoredVoiceInfo>(
    validatedList.map((item) => [item.speakerId, item.validated])
  );

  // 2. Prepare per-speaker texts (pronunciation dict -> Uzbek normalizer -> <laugh>) & safe single-emotion styles
  const cleanDict = normalizePronunciationDictionary(pronunciationDictionary || []);
  const decimalStyle = DUBBING_MODELS_CONFIG.decimalPronunciationStyle || "butun";

  const jobs: PreparedVoiceLockSpeakerJob[] = [];

  for (const spId of targetSpeakerIds) {
    const sp = speakerMap.get(spId)!;
    const spTurns = speakerTurnGroups.get(spId)!;
    const voiceType = resolveEffectiveVoiceType(sp);
    const voiceId = String(sp.voiceId || "").trim();
    const identityVersion = String(sp.identityVersion || `${voiceId}-v1`).trim();

    const preparedTexts: string[] = [];
    const preparedStyles: string[] = [];
    let expectedSpeechSec = 0;
    let totalChars = 0;

    for (const t of spTurns) {
      const windowSec =
        typeof t.startSec === "number" && typeof t.endSec === "number" && t.endSec > t.startSec
          ? Math.max(0.5, t.endSec - t.startSec)
          : 0;
      const prepared = prepareTurnTextForTts({
        rawText: t.text,
        pronunciationDictionary: cleanDict,
        intonationRu: t.intonationRu,
        useDeliveryEmotions,
        windowSec,
        gapAfterSec: t.gapAfterSec,
        decimalStyle,
      });
      const finalText = stripLegacyPauseArtifacts(prepared.ttsText);
      const safeStyle = extractVoiceLockSafeEmotion(t.intonationRu, useDeliveryEmotions);
      if (!VOICE_LOCK_ALLOWED_STYLES.has(safeStyle)) {
        throw new Error(`Недопустимый стиль Voice Lock: "${safeStyle}"`);
      }

      preparedTexts.push(finalText);
      preparedStyles.push(safeStyle);

      // Estimate speech duration conservatively from syllables / 4.8 + inter-turn pause (0.35s)
      const syl = Math.max(1, countSyllables(finalText));
      expectedSpeechSec += Math.max(0.35, syl / 4.8) + 0.35;
      totalChars += finalText.length + safeStyle.length + 12;
    }

    expectedSpeechSec = Math.round(expectedSpeechSec * 100) / 100;
    // Conservative token estimate for Uzbek Latin text + metadata (~3.0 chars/token)
    const estimatedTokens = Math.ceil(totalChars / 3.0);

    // Pre-flight guard: strictly enforce < 600s speech AND < 7500 tokens before ANY TTS call
    if (expectedSpeechSec >= VOICE_LOCK_MAX_SPEECH_SEC_PER_SPEAKER) {
      throw new Error(
        `Превышен лимит длительности речи Voice Lock для спикера «${sp.speakerName}»: ожидается ${expectedSpeechSec.toFixed(1)}с (лимит < ${VOICE_LOCK_MAX_SPEECH_SEC_PER_SPEAKER}с). Автоматическое разбиение отключено.`
      );
    }
    if (estimatedTokens >= VOICE_LOCK_MAX_TOKENS_PER_SPEAKER) {
      throw new Error(
        `Превышен лимит токенов Voice Lock для спикера «${sp.speakerName}»: ~${estimatedTokens} токенов (лимит < ${VOICE_LOCK_MAX_TOKENS_PER_SPEAKER}). Автоматическое разбиение отключено.`
      );
    }

    const cacheKey = computeVoiceLockSpeakerCacheHash({
      voiceId,
      voiceType,
      identityVersion,
      model: DUBBING_MODELS_CONFIG.ttsDubbingModel,
      parts: spTurns.map((t, i) => ({
        turnId: t.id,
        text: preparedTexts[i],
        style: preparedStyles[i],
      })),
      pronunciationDictionary: cleanDict,
      pipelineVersion: currentVoiceLockPipelineVersion(),
    });

    jobs.push({
      speakerId: spId,
      speaker: sp,
      voiceType,
      voiceId,
      identityVersion,
      validatedVoice: validatedVoicesBySpeaker.get(spId)!,
      turns: spTurns,
      preparedTexts,
      preparedStyles,
      expectedSpeechSec,
      estimatedTokens,
      cacheKey,
    });
  }

  return {
    rawInputTurns,
    strictTimeWindow,
    useDeliveryEmotions,
    bypassCache,
    onlySpeakerId,
    jobs,
  };
}

/** Измеряет F0 части целиком и по окнам ~15–20 с. */
export function measureChunkPitch(pcm: Buffer, gender: "male" | "female"): VoiceChunkPitch {
  const durSec = pcm.length / PCM_BYTES_PER_SEC;
  const f0 = (buf: Buffer) =>
    analyzeVoiceLockSegmentAcoustics(buf, gender, "chunk", 0, buf.length / PCM_BYTES_PER_SEC).f0MedHz;
  const count = Math.max(1, Math.round(durSec / 17));
  const winSec = durSec / count;
  const windows =
    count > 1
      ? Array.from({ length: count }, (_, i) => ({
          f0Hz: f0(extractPcmWindowSec(pcm, i * winSec, (i + 1) * winSec)),
          durSec: winSec,
        }))
      : [];
  return { f0Hz: f0(pcm), durSec, windows };
}

function isTransientTtsError(err: any): boolean {
  const status = Number(err?.status ?? err?.statusCode ?? err?.code);
  return (status >= 500 && status < 600) || Boolean(err?.emptyTtsAudio);
}

/**
 * Озвучивает трек спикера короткими частями одним и тем же voice_... ID.
 * Эталон — тон, который звучит большую часть трека. Часть, ушедшая от эталона, переозвучивается
 * до VOICE_LOCK_MAX_CHUNK_RETRIES раз; остаётся ближайший к эталону дубль, а если порог так и
 * не пройден, часть помечается ok=false (без скрытой замены голоса).
 */
async function synthesizeSpeakerTrackInChunks(
  ai: GoogleGenAI,
  params: {
    job: PreparedVoiceLockSpeakerJob;
    voiceConfig: any;
    gender: "male" | "female";
    fakeFault: VoiceLockFakeFault | null;
    onTtsCall: () => void;
    onProgress: (progress: number, statusTextRu: string) => void;
  }
): Promise<{ rawPcm: Buffer; chunks: VoiceLockChunkReport[] }> {
  const { job, voiceConfig, gender, fakeFault, onTtsCall, onProgress } = params;
  const ranges = planVoiceLockChunks(job.preparedTexts);

  const requestChunk = async (chunkIndex: number, attempt: number): Promise<Buffer> => {
    const { start, end } = ranges[chunkIndex];
    const parts = job.preparedTexts.slice(start, end).map((text, k) => ({
      text,
      speechMetadata: { style: job.preparedStyles[start + k] },
    }));
    emitTtsPayloadObservation({
      channel: "google_voice_lock",
      voiceConfig,
      usedMultiSpeaker: false,
      speakerId: job.speakerId,
      voiceId: job.voiceId,
      voiceType: job.voiceType,
      identityVersion: job.identityVersion,
      parts: parts.map((p) => ({ text: p.text, style: p.speechMetadata.style })),
    });

    if (isFakeDubbingTtsEnabled()) {
      onTtsCall();
      // 320 Гц — тот же тон, что у generateSyntheticBlockPcm в точечной перегенерации
      const freq =
        320 *
        (fakeFault?.chunkPitchMultiplier?.(chunkIndex, attempt) ?? 1);
      const gap = Buffer.alloc(Math.round(0.45 * PCM_SAMPLE_RATE) * 2);
      return Buffer.concat(
        parts.flatMap((p, k) => {
          const expSec = Math.max(0.35, Math.max(1, countSyllables(p.text)) / 4.8);
          const explicit = fakeFault?.overrideTurnDurationSecByIndex?.[start + k];
          const ratio = fakeFault?.fastCompleteTurnByIndex?.[start + k];
          const dur = explicit || (ratio ? Math.max(0.35, expSec * ratio) : expSec);
          const tone = generateSyntheticTurnPcm(dur, freq);
          return k === 0 ? [tone] : [gap, tone];
        })
      );
    }

    const resp = await ai.models.generateContent({
      model: DUBBING_MODELS_CONFIG.ttsDubbingModel,
      contents: [{ role: "user", parts: parts as any }],
      config: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig } },
    });
    onTtsCall();
    recordGoogleTtsCalls(1);
    const audioParts = (resp.candidates?.[0]?.content?.parts || []).filter(
      (p: any) => typeof p?.inlineData?.data === "string"
    );
    if (audioParts.length === 0) {
      throw Object.assign(
        new Error(
          `Gemini TTS вернул пустое аудио для спикера «${job.speaker.speakerName}» (${job.voiceId}), часть ${chunkIndex + 1}/${ranges.length}.`
        ),
        { emptyTtsAudio: true }
      );
    }
    const pause = Buffer.alloc(Math.floor(PCM_SAMPLE_RATE * 0.3) * 2);
    return Buffer.concat(
      audioParts.flatMap((ap: any, k: number) => {
        const pcm = decodeAudioBytesToPcm24kMono(
          Buffer.from(ap.inlineData.data, "base64"),
          ap.inlineData.mimeType
        );
        return k === 0 ? [pcm] : [pause, pcm];
      })
    );
  };

  type Take = { pcm: Buffer; pitch: VoiceChunkPitch; attempts: number };
  const takes: Take[] = new Array(ranges.length);
  let done = 0;
  let next = 0;
  let aborted = false;
  const worker = async () => {
    while (!aborted && next < ranges.length) {
      const ci = next++;
      try {
        let pcm: Buffer;
        try {
          pcm = await requestChunk(ci, 0);
        } catch (err) {
          if (!isTransientTtsError(err)) throw err;
          pcm = await requestChunk(ci, 0);
        }
        takes[ci] = { pcm, pitch: measureChunkPitch(pcm, gender), attempts: 1 };
      } catch (err) {
        aborted = true; // не тратить квоту на остальные части: без этой трек всё равно не собрать
        throw err;
      }
      done += 1;
      onProgress(
        25 + Math.round((done / ranges.length) * 25),
        `Озвучено частей: ${done} из ${ranges.length}`
      );
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(VOICE_LOCK_CHUNK_CONCURRENCY, ranges.length) }, worker)
  );

  const anchorHz = computePitchAnchorHz(
    takes.flatMap((t) => (t.pitch.windows.length > 0 ? t.pitch.windows : [t.pitch]))
  );

  const chunks: VoiceLockChunkReport[] = [];
  for (let ci = 0; ci < takes.length; ci++) {
    let best = takes[ci];
    let verdict = evaluateChunkDrift(best.pitch, anchorHz);
    let attempts = 1;
    while (!verdict.ok && attempts <= VOICE_LOCK_MAX_CHUNK_RETRIES) {
      onProgress(52, `Голос изменился в части ${ci + 1} из ${takes.length}, переозвучиваю…`);
      let pcm: Buffer;
      try {
        pcm = await requestChunk(ci, attempts);
      } catch (err: any) {
        // Дубль не получился (например, квота): остаётся лучший из уже готовых, часть будет помечена
        console.warn(`[VOICE LOCK] retake of chunk ${ci + 1} failed:`, err?.message || err);
        break;
      }
      attempts += 1;
      const pitch = measureChunkPitch(pcm, gender);
      const v = evaluateChunkDrift(pitch, anchorHz);
      // Дубль без измеримого тона не может подтвердить голос
      if (pitch.f0Hz > 0 && v.score < verdict.score) {
        best = { pcm, pitch, attempts };
        verdict = v;
      }
    }
    takes[ci] = best;
    chunks.push({
      chunkIndex: ci,
      startTurnIndex: ranges[ci].start,
      endTurnIndex: ranges[ci].end,
      durationSec: Math.round(best.pitch.durSec * 100) / 100,
      f0MedHz: best.pitch.f0Hz,
      semitonesFromAnchor: verdict.chunkSemitones,
      worstWindowSemitones: verdict.worstWindowSemitones,
      attempts,
      ok: verdict.ok,
    });
  }

  const joinGap = Buffer.alloc(Math.round(0.45 * PCM_SAMPLE_RATE) * 2);
  return {
    rawPcm: Buffer.concat(takes.flatMap((t, i) => (i === 0 ? [t.pcm] : [joinGap, t.pcm]))),
    chunks,
  };
}

export async function executePreparedVoiceLockPlan(
  ai: GoogleGenAI,
  plan: PreparedVoiceLockPlan,
  options?: {
    onSpeakerProgress?: (progress: VoiceLockSpeakerProgress) => void;
  }
): Promise<VoiceLockExecutionResult> {
  const { rawInputTurns, strictTimeWindow, bypassCache, onlySpeakerId, jobs } = plan;
  const emitProgress = (p: VoiceLockSpeakerProgress) => {
    try {
      options?.onSpeakerProgress?.(p);
    } catch {
      // Never let progress listener break synthesis
    }
  };

  interface SpeakerWorkerOutput {
    track: VoiceLockSpeakerTrackReport;
    clipsByGlobalIndex: Array<{
      globalIndex: number;
      pcm: Buffer;
      detail: VoiceLockTurnAlignmentDetail;
      qa: TurnQaStatus;
      qaReason?: string;
      speakerTrackStatus: "ok" | "failed";
      trackCrashed?: boolean;
    }>;
    ttsCallsUsed: number;
    alignmentCallsUsed: number;
    identityQaCallsUsed: number;
    ttsWallTimeMs: number;
    alignmentWallTimeMs: number;
    provider: "google" | "cache" | "fake" | null;
  }

  // 3. Execute BOTH speakers' tracks concurrently via Promise.all.
  // Each speaker worker is isolated in try/catch so if one track fails or crashes,
  // the other speaker's track STILL completes, saves to cache, and remains downloadable.
  const workerOutputs: SpeakerWorkerOutput[] = await Promise.all(
    jobs.map(async (job): Promise<SpeakerWorkerOutput> => {
      const sp = job.speaker;
      const gender: "male" | "female" = sp.gender === "female" ? "female" : "male";
      const voiceConfig = buildSingleSpeakerVoiceConfig(sp);

      const sentStylesSummary = job.turns.map((t, i) => ({
        turnId: t.id,
        globalIndex: t.index,
        intonationRu: String(t.intonationRu || ""),
        style: job.preparedStyles[i],
      }));

      const makeProgress = (
        stage: VoiceLockSpeakerStage,
        progress: number,
        statusTextRu: string,
        extra?: Partial<VoiceLockSpeakerProgress>
      ): VoiceLockSpeakerProgress => ({
        speakerId: job.speakerId,
        speakerName: sp.speakerName,
        gender,
        voiceId: job.voiceId,
        identityVersion: job.identityVersion,
        stage,
        progress,
        statusTextRu,
        turnsCount: job.turns.length,
        ...extra,
      });

      let spTtsCalls = 0;
      let spAlignCalls = 0;
      let spIdQaCalls = 0;
      let spTtsWallMs = 0;
      let spAlignWallMs = 0;
      let spProvider: "google" | "cache" | "fake" | null = null;

      try {
        emitProgress(makeProgress("validating_voice", 10, "Голос проверен, подготовка трека…"));

        // Check whole-speaker Voice Lock cache FIRST (never sub-block cache!)
        if (!bypassCache) {
          const cached = loadCachedVoiceLockSpeakerTrack(
            job.cacheKey,
            job.turns.length,
            job.voiceId,
            job.identityVersion
          );
          if (cached) {
            spProvider = "cache";
            const rawPcm = Buffer.from(cached.rawPcmBase64, "base64");
            const rawWavBuffer = buildWav24k(rawPcm);
            const cachedClips = cached.clipsBase64.map((b64) => Buffer.from(b64, "base64"));

            const clipsByGlobalIndex = job.turns.map((turn, i) => ({
              globalIndex: turn.index,
              pcm: cachedClips[i],
              detail: { ...cached.turnDetails[i], method: `cache:${cached.turnDetails[i].method}` },
              qa: "ok" as TurnQaStatus,
              speakerTrackStatus: "ok" as const,
            }));

            emitProgress(
              makeProgress("done", 100, "Загружено из кэша Voice Lock", {
                fromCache: true,
                okTurns: job.turns.length,
                failedTurns: 0,
                ttsCallsUsed: 0,
              })
            );

            return {
              track: {
                speakerId: job.speakerId,
                speakerName: sp.speakerName,
                gender,
                voiceType: job.voiceType,
                voiceId: job.voiceId,
                identityVersion: job.identityVersion,
                cacheKey: job.cacheKey,
                fromCache: true,
                status: "ok",
                failureReasons: [],
                warnings: [],
                badClipIndices: [],
                okTurns: job.turns.length,
                failedTurns: 0,
                turnCount: job.turns.length,
                partsSentCount: job.turns.length,
                expectedSpeechSec: job.expectedSpeechSec,
                estimatedTokens: job.estimatedTokens,
                rawDurationSec: Math.round((rawPcm.length / PCM_BYTES_PER_SEC) * 100) / 100,
                ttsCallsUsed: 0,
                alignmentCallsUsed: 0,
                identityQaCallsUsed: 0,
                ttsWallTimeMs: 0,
                alignmentWallTimeMs: 0,
                identityQaWallTimeMs: 0,
                rawPcm,
                rawWavBuffer,
                sentStyles: sentStylesSummary,
                turnDetails: cached.turnDetails,
                acoustics: cached.acoustics,
                identityQa: { ...cached.identityQa, usedApiCall: false },
              },
              clipsByGlobalIndex,
              ttsCallsUsed: 0,
              alignmentCallsUsed: 0,
              identityQaCallsUsed: 0,
              ttsWallTimeMs: 0,
              alignmentWallTimeMs: 0,
              provider: "cache",
            };
          }
        }

        const fakeFault =
          isFakeDubbingTtsEnabled() && voiceLockFakeFaultInjector
            ? voiceLockFakeFaultInjector({ speaker: sp, turns: job.turns })
            : null;

        // Build single-speaker parts: NO `speaker` field in speechMetadata, ONLY `{ style }`!
        const requestParts = job.turns.map((_t, i) => ({
          text: job.preparedTexts[i],
          speechMetadata: {
            style: job.preparedStyles[i],
          },
        }));

        if (!isVoiceLockChunkedEnabled()) emitTtsPayloadObservation({
          channel: "google_voice_lock",
          voiceConfig,
          usedMultiSpeaker: false,
          speakerId: sp.speakerId,
          voiceId: job.voiceId,
          voiceType: job.voiceType,
          identityVersion: job.identityVersion,
          parts: requestParts.map((p) => ({
            text: p.text,
            style: p.speechMetadata.style,
          })),
        });

        emitProgress(
          makeProgress("tts", 25, `Озвучка трека (${job.turns.length} реплик)…`)
        );

        if (fakeFault?.throwError) {
          throw new Error(fakeFault.throwError);
        }

        // Короткие части одним voice_... с проверкой тона; при VOICE_LOCK_CHUNKED=0 — один запрос на спикера.
        // Подмены голоса и kie.ai нет ни в одном режиме.
        let rawPcm: Buffer;
        let chunkReports: VoiceLockChunkReport[] = [];
        const tTtsStart = Date.now();
        if (isVoiceLockChunkedEnabled()) {
          const track = await synthesizeSpeakerTrackInChunks(ai, {
            job,
            voiceConfig,
            gender,
            fakeFault,
            onTtsCall: () => {
              spTtsCalls += 1;
            },
            onProgress: (progress, text) =>
              emitProgress(makeProgress("tts", progress, text, { ttsCallsUsed: spTtsCalls })),
          });
          rawPcm = track.rawPcm;
          chunkReports = track.chunks;
          spProvider = isFakeDubbingTtsEnabled() ? "fake" : "google";
        } else if (isFakeDubbingTtsEnabled()) {
          const freq = gender === "female" ? 235 : 135;
          const fakeBlock = generateSyntheticBlockPcm(
            job.preparedTexts.map((txt, idx) => {
              const syl = Math.max(1, countSyllables(txt));
              const expSec = Math.max(0.35, syl / 4.8);
              const explicitDur = fakeFault?.overrideTurnDurationSecByIndex?.[idx];
              const fastRatio = fakeFault?.fastCompleteTurnByIndex?.[idx];
              const overrideDurationSec =
                typeof explicitDur === "number" && explicitDur > 0
                  ? explicitDur
                  : typeof fastRatio === "number" && fastRatio > 0
                    ? Math.max(0.35, expSec * fastRatio)
                    : undefined;
              return {
                syllables: syl,
                speakerKey: `${sp.speakerId}_${freq}`,
                overrideDurationSec,
              };
            }),
            0.45
          );
          rawPcm = fakeBlock.pcm;
          spTtsCalls = 1; // Count the logical single-speaker TTS call in fake tests too
          spProvider = "fake";
        } else {
          const resp = await ai.models.generateContent({
            model: DUBBING_MODELS_CONFIG.ttsDubbingModel, // STRICTLY gemini-3.8-flash-tts
            contents: [
              {
                role: "user",
                parts: requestParts as any,
              },
            ],
            config: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig,
              },
            },
          });
          spTtsCalls = 1;
          recordGoogleTtsCalls(1);
          spProvider = "google";

          const resParts = resp.candidates?.[0]?.content?.parts || [];
          const audioParts = resParts.filter((p: any) => typeof p?.inlineData?.data === "string");
          if (audioParts.length === 0) {
            throw new Error(
              `Gemini TTS вернул пустое аудио для трека Voice Lock спикера «${sp.speakerName}» (${job.voiceId}).`
            );
          }
          const pause300ms = Buffer.alloc(Math.floor(PCM_SAMPLE_RATE * 0.3) * 2);
          const pieces = audioParts.map((ap: any) =>
            decodeAudioBytesToPcm24kMono(
              Buffer.from(ap.inlineData.data, "base64"),
              ap.inlineData.mimeType
            )
          );
          rawPcm =
            pieces.length > 1
              ? Buffer.concat(
                  pieces.flatMap((buf, idx) => (idx === 0 ? [buf] : [pause300ms, buf]))
                )
              : pieces[0];
        }
        spTtsWallMs = Date.now() - tTtsStart;

        const rawWavBuffer = buildWav24k(rawPcm);
        const rawDurationSec = Math.round((rawPcm.length / PCM_BYTES_PER_SEC) * 100) / 100;

        emitProgress(
          makeProgress("aligning", 60, `Выравнивание ${job.turns.length} реплик (Hydrogen)…`, {
            ttsCallsUsed: spTtsCalls,
          })
        );

        // 4. Separate gemini-4-hydrogen alignment for this speaker's track
        const aligned = await alignWholeSpeakerTrackWithHydrogen(ai, {
          rawPcm,
          speaker: sp,
          turns: job.turns.map((t, i) => ({
            turnId: t.id,
            globalIndex: t.index,
            text: job.preparedTexts[i],
            style: job.preparedStyles[i],
          })),
          fakeFault,
        });
        spAlignCalls = aligned.usedApiCall ? 1 : 0;
        spAlignWallMs = aligned.wallTimeMs;

        // Prepare raw sliced clips (already RMS-trimmed by slicePcmByAlignmentSegments)
        const rawClipPcms: Buffer[] = [];
        const qaSlicedClips: Array<{
          pcm: Buffer;
          startMs: number;
          endMs: number;
          durationSec: number;
          method: string;
          spokenText?: string;
          detectedVoice?: "male" | "female" | "unknown";
          boundarySnapped?: boolean;
          boundaryIssue?: string;
        }> = [];

        let cursorMs = 0;
        const trackFailureReasons: string[] = [];
        if (aligned.error) {
          trackFailureReasons.push(aligned.error);
        }
        const driftReasonByTurn = new Map<number, string>();
        for (const c of chunkReports) {
          if (c.ok) continue;
          const worst =
            Math.abs(c.worstWindowSemitones) > Math.abs(c.semitonesFromAnchor)
              ? c.worstWindowSemitones
              : c.semitonesFromAnchor;
          const reason = `голос отличается от остального трека (${worst > 0 ? "+" : ""}${worst.toFixed(1)} пт, дублей: ${c.attempts})`;
          trackFailureReasons.push(
            `voice_drift (реплики ${c.startTurnIndex + 1}–${c.endTurnIndex} спикера): ${reason}`
          );
          for (let i = c.startTurnIndex; i < c.endTurnIndex; i++) driftReasonByTurn.set(i, reason);
        }

        for (let i = 0; i < job.turns.length; i++) {
          const clip = aligned.clips[i];
          const row = aligned.rows[i];
          if (clip && row.found && clip.pcm.length > 0) {
            const trimmedPcm = trimSilenceEdgesPcm(clip.pcm);
            rawClipPcms.push(trimmedPcm);
            const sMs = Math.max(cursorMs, clip.startMs);
            const eMs = Math.max(sMs + 100, clip.endMs);
            qaSlicedClips.push({
              pcm: trimmedPcm,
              startMs: sMs,
              endMs: eMs,
              durationSec: Math.round((trimmedPcm.length / PCM_BYTES_PER_SEC) * 100) / 100,
              method: clip.method,
              spokenText: row.spokenText,
              detectedVoice: gender,
              boundarySnapped: row.boundarySnapped,
              boundaryIssue: row.boundaryIssue,
            });
            cursorMs = eMs;
          } else {
            const emptyFallback = Buffer.alloc(Math.round(0.35 * PCM_BYTES_PER_SEC), 0);
            rawClipPcms.push(emptyFallback);
            const sMs = cursorMs;
            const eMs = sMs + 350;
            const issue = row?.boundaryIssue || `missing_turn (${job.turns[i].id})`;
            trackFailureReasons.push(issue);
            qaSlicedClips.push({
              pcm: emptyFallback,
              startMs: sMs,
              endMs: eMs,
              durationSec: 0.35,
              method: "missing_turn",
              spokenText: row?.spokenText || "",
              detectedVoice: "unknown",
              boundarySnapped: false,
              boundaryIssue: issue,
            });
            cursorMs = eMs;
          }
        }

        // Loudness leveling: -18 LUFS regular, -21 LUFS for `softly`, true peak <= -1.0 dBFS
        const leveled = levelSubBlockClipsLoudness(
          rawClipPcms.map((pcm, i) => ({
            pcm,
            speaker: sp.speakerId,
            style: job.preparedStyles[i],
          })),
          {
            sampleRate: PCM_SAMPLE_RATE,
            defaultTargetLufs: -18.0,
            quietlyTargetLufs: -21.0,
            ceilingDbfs: -1.0,
          }
        );

        const leveledPcms = leveled.map((l, i) => l?.pcm ?? rawClipPcms[i]);

        // Update QA clips with leveled PCMs for text/duration/order evaluation
        const expectedQaTurns: BatchInputTurn[] = job.turns.map((t, i) => ({
          ...t,
          cleanSpeechText: job.preparedTexts[i],
          style: job.preparedStyles[i],
        }));

        // Part 2: Batched Hydrogen re-transcription on any suspect short (<0.65 ratio) or fast (>7.5 syl/s) sliced clips
        const clipRetrans = await verifySuspectTruncatedClipsWithHydrogen(ai, {
          speaker: sp,
          turns: job.turns.map((t, i) => ({
            turnIndex: i,
            turnId: t.id,
            expectedText: job.preparedTexts[i],
            pcm: leveledPcms[i],
            found: Boolean(aligned.rows[i]?.found),
            method: qaSlicedClips[i].method,
          })),
          fakeFault,
        });
        const spClipRetransCalls = clipRetrans.usedApiCall ? 1 : 0;
        spAlignCalls += spClipRetransCalls;

        const singleSpeakerMap = new Map<string, ResolvedBatchSpeaker>([[sp.speakerId, sp]]);
        const qaEval = evaluateSubBlockQa({
          expectedTurns: expectedQaTurns,
          slicedClips: qaSlicedClips.map((c, i) => ({
            ...c,
            pcm: leveledPcms[i],
          })),
          transcriptText: aligned.rows.map((r) => r.spokenText).filter(Boolean).join(" "),
          speakerMap: singleSpeakerMap,
          voiceLockMode: true,
          clipRetranscriptionResults: clipRetrans.verdicts,
        });

        if (!qaEval.passed) {
          for (const r of qaEval.reasons) {
            if (!trackFailureReasons.includes(r)) trackFailureReasons.push(r);
          }
        }

        emitProgress(
          makeProgress("identity_qa", 85, "Проверка постоянства голоса (Identity QA)…", {
            ttsCallsUsed: spTtsCalls,
          })
        );

        // 5. Voice Identity QA (sample_audio vs beginning / middle / end 30s) + local acoustics
        const idQaRes = await runVoiceIdentityQaWithHydrogen(ai, {
          speaker: sp,
          validatedVoice: job.validatedVoice,
          rawPcm,
          fakeFault,
        });
        spIdQaCalls = idQaRes.identityQa.usedApiCall ? 1 : 0;

        if (!idQaRes.identityQa.passed) {
          trackFailureReasons.push(
            `voice_identity_qa_failed: ${idQaRes.identityQa.explanationRu}`
          );
        }

        // Per-turn acoustic outlier check (warning ONLY — «🎧 послушать», never sets qa="failed")
        const outlierAnalysis = analyzeSpeakerTurnAcousticsAndOutliers({
          clips: job.turns.map((t, i) => ({
            turnId: t.id,
            globalIndex: t.index,
            rawPcm: rawClipPcms[i],
            lufsBefore: leveled[i]?.lufsBefore ?? null,
          })),
          gender,
        });

        const trackStatus: "ok" | "failed" =
          trackFailureReasons.length === 0 && qaEval.passed && idQaRes.identityQa.passed
            ? "ok"
            : "failed";

        const turnDetails: VoiceLockTurnAlignmentDetail[] = job.turns.map((t, i) => {
          const outlier = outlierAnalysis.perTurn[i];
          return {
            turnId: t.id,
            globalIndex: t.index,
            speakerTurnIndex: i,
            startSec: aligned.rows[i]?.startSec ?? 0,
            endSec: aligned.rows[i]?.endSec ?? 0,
            spokenText: aligned.rows[i]?.spokenText ?? "",
            found: Boolean(aligned.rows[i]?.found),
            confidence: aligned.rows[i]?.confidence ?? 0,
            method: qaSlicedClips[i].method,
            boundarySnapped: Boolean(qaSlicedClips[i].boundarySnapped),
            boundaryIssue: qaSlicedClips[i].boundaryIssue,
            sentText: job.preparedTexts[i],
            sentStyle: job.preparedStyles[i],
            lufsBefore: leveled[i]?.lufsBefore ?? null,
            lufsAfter: leveled[i]?.lufsAfter ?? null,
            truePeakAfterDbfs: leveled[i]?.truePeakAfterDbfs ?? null,
            listenFlag: (outlier?.listenFlag ?? false) || driftReasonByTurn.has(i),
            listenReasons: [
              ...(driftReasonByTurn.has(i) ? [driftReasonByTurn.get(i)!] : []),
              ...(outlier?.listenReasons ?? []),
            ],
            acousticMetrics: outlier?.metrics,
          };
        });

        // Track-level status stays "failed" if ANY clip failed or Identity QA failed,
        // while per-turn qa="failed" & qaReason are assigned ONLY to genuinely bad indices from qaEval.badClipIndices
        // (plus any missing turns). All other turns of the speaker receive qa="ok".
        const badIndexSet = new Set<number>(qaEval.badClipIndices || []);
        for (let i = 0; i < job.turns.length; i++) {
          if (!aligned.rows[i]?.found || qaSlicedClips[i].method === "missing_turn") {
            badIndexSet.add(i);
          }
        }
        const sortedBadIndices = Array.from(badIndexSet).sort((a, b) => a - b);

        const clipsByGlobalIndex = job.turns.map((turn, i) => {
          const isBadTurn = badIndexSet.has(i);
          const turnReasons = qaEval.perClipReasons?.[i] || [];
          const perTurnQaReason = isBadTurn
            ? turnReasons.length > 0
              ? turnReasons.join("; ")
              : !aligned.rows[i]?.found || qaSlicedClips[i].method === "missing_turn"
                ? `turn_${i}_missing_in_alignment`
                : aligned.rows[i]?.boundaryIssue || "clip_qa_failed"
            : undefined;

          return {
            globalIndex: turn.index,
            pcm: leveledPcms[i],
            detail: turnDetails[i],
            qa: (isBadTurn ? "failed" : "ok") as TurnQaStatus,
            qaReason: perTurnQaReason,
            speakerTrackStatus: trackStatus,
          };
        });

        // Save whole-speaker track to separate Voice Lock cache ONLY when completely passed
        if (!bypassCache && trackStatus === "ok") {
          saveCachedVoiceLockSpeakerTrack({
            v: 1,
            pipelineVersion: currentVoiceLockPipelineVersion(),
            cacheKey: job.cacheKey,
            voiceId: job.voiceId,
            voiceType: job.voiceType,
            identityVersion: job.identityVersion,
            model: DUBBING_MODELS_CONFIG.ttsDubbingModel,
            savedAt: new Date().toISOString(),
            rawPcmBase64: rawPcm.toString("base64"),
            clipsBase64: leveledPcms.map((p) => p.toString("base64")),
            turnDetails,
            acoustics: idQaRes.acoustics,
            identityQa: idQaRes.identityQa,
          });
        }

        const okTurnsCount = job.turns.length - badIndexSet.size;
        const failedTurnsCount = badIndexSet.size;

        emitProgress(
          makeProgress(
            trackStatus === "ok" ? "done" : "failed",
            100,
            trackStatus === "ok"
              ? `Готово (${okTurnsCount}/${job.turns.length} реплик)`
              : `Ошибка QA (${trackFailureReasons[0] || "проверка не пройдена"})`,
            {
              error: trackStatus === "failed" ? trackFailureReasons.join("; ") : null,
              fromCache: false,
              okTurns: okTurnsCount,
              failedTurns: failedTurnsCount,
              ttsCallsUsed: spTtsCalls,
            }
          )
        );

        return {
          track: {
            speakerId: job.speakerId,
            speakerName: sp.speakerName,
            gender,
            voiceType: job.voiceType,
            voiceId: job.voiceId,
            identityVersion: job.identityVersion,
            cacheKey: job.cacheKey,
            fromCache: false,
            status: trackStatus,
            failureReasons: trackFailureReasons,
            warnings: [
              ...(qaEval.warnings || []),
              ...(aligned.lostAudioGaps || []).map((g) => g.messageRu),
            ],
            badClipIndices: sortedBadIndices,
            okTurns: okTurnsCount,
            failedTurns: failedTurnsCount,
            turnCount: job.turns.length,
            partsSentCount: requestParts.length,
            expectedSpeechSec: job.expectedSpeechSec,
            estimatedTokens: job.estimatedTokens,
            rawDurationSec,
            ttsCallsUsed: spTtsCalls,
            alignmentCallsUsed: spAlignCalls,
            identityQaCallsUsed: spIdQaCalls,
            ttsWallTimeMs: spTtsWallMs,
            alignmentWallTimeMs: spAlignWallMs,
            identityQaWallTimeMs: idQaRes.wallTimeMs,
            rawPcm,
            rawWavBuffer,
            sentStyles: sentStylesSummary,
            turnDetails,
            acoustics: idQaRes.acoustics,
            identityQa: idQaRes.identityQa,
            lostAudioGaps: aligned.lostAudioGaps || [],
            clipRetranscriptionCallsUsed: spClipRetransCalls,
            chunks: chunkReports,
          },
          clipsByGlobalIndex,
          ttsCallsUsed: spTtsCalls,
          alignmentCallsUsed: spAlignCalls,
          identityQaCallsUsed: spIdQaCalls,
          ttsWallTimeMs: spTtsWallMs,
          alignmentWallTimeMs: spAlignWallMs,
          provider: spProvider,
        };
      } catch (err: any) {
        const errMsg = String(err?.message || err || "Неизвестная ошибка трека спикера").trim();
        console.error(
          `[VOICE LOCK] Speaker track "${sp.speakerName}" (${job.speakerId}) failed:`,
          errMsg
        );

        emitProgress(
          makeProgress("failed", 100, `Ошибка трека: ${errMsg}`, {
            error: errMsg,
            fromCache: false,
            okTurns: 0,
            failedTurns: job.turns.length,
            ttsCallsUsed: spTtsCalls,
          })
        );

        const emptyDetailList: VoiceLockTurnAlignmentDetail[] = job.turns.map((t, i) => ({
          turnId: t.id,
          globalIndex: t.index,
          speakerTurnIndex: i,
          startSec: 0,
          endSec: 0,
          spokenText: "",
          found: false,
          confidence: 0,
          method: "speaker_track_error",
          boundarySnapped: false,
          boundaryIssue: errMsg,
          sentText: job.preparedTexts[i],
          sentStyle: job.preparedStyles[i],
          lufsBefore: null,
          lufsAfter: null,
          truePeakAfterDbfs: null,
        }));

        const clipsByGlobalIndex = job.turns.map((turn, i) => ({
          globalIndex: turn.index,
          pcm: Buffer.alloc(0),
          detail: emptyDetailList[i],
          qa: "failed" as TurnQaStatus,
          qaReason: errMsg,
          speakerTrackStatus: "failed" as const,
          trackCrashed: true,
        }));

        const makeEmptySegment = (
          label: "beginning" | "middle" | "end"
        ): VoiceLockAcousticsSegment => ({
          label,
          startSec: 0,
          endSec: 0,
          durSec: 0,
          f0MedHz: 0,
          f0P10Hz: 0,
          f0P90Hz: 0,
          centroidHz: 0,
          tiltDb: 0,
          hnrProxy: 0,
          mfcc: [],
        });

        return {
          track: {
            speakerId: job.speakerId,
            speakerName: sp.speakerName,
            gender,
            voiceType: job.voiceType,
            voiceId: job.voiceId,
            identityVersion: job.identityVersion,
            cacheKey: job.cacheKey,
            fromCache: false,
            status: "failed",
            failureReasons: [errMsg],
            warnings: [],
            badClipIndices: job.turns.map((_, i) => i),
            okTurns: 0,
            failedTurns: job.turns.length,
            turnCount: job.turns.length,
            partsSentCount: job.turns.length,
            expectedSpeechSec: job.expectedSpeechSec,
            estimatedTokens: job.estimatedTokens,
            rawDurationSec: 0,
            ttsCallsUsed: spTtsCalls,
            alignmentCallsUsed: spAlignCalls,
            identityQaCallsUsed: spIdQaCalls,
            ttsWallTimeMs: spTtsWallMs,
            alignmentWallTimeMs: spAlignWallMs,
            identityQaWallTimeMs: 0,
            rawPcm: Buffer.alloc(0),
            rawWavBuffer: Buffer.alloc(0),
            sentStyles: sentStylesSummary,
            turnDetails: emptyDetailList,
            acoustics: {
              beginning: makeEmptySegment("beginning"),
              middle: makeEmptySegment("middle"),
              end: makeEmptySegment("end"),
              mfccDistBegMid: 0,
              mfccDistBegEnd: 0,
              mfccDistMidEnd: 0,
            },
            identityQa: {
              sameSpeakerBeginning: false,
              sameSpeakerMiddle: false,
              sameSpeakerEnd: false,
              driftDetected: true,
              confidence: 0,
              explanationRu: `Трек спикера завершился с ошибкой: ${errMsg}`,
              passed: false,
              usedApiCall: false,
            },
          },
          clipsByGlobalIndex,
          ttsCallsUsed: spTtsCalls,
          alignmentCallsUsed: spAlignCalls,
          identityQaCallsUsed: spIdQaCalls,
          ttsWallTimeMs: spTtsWallMs,
          alignmentWallTimeMs: spAlignWallMs,
          provider: spProvider,
        };
      }
    })
  );

  // Merge worker outputs in deterministic speaker order
  const speakerTracks: VoiceLockSpeakerTrackReport[] = [];
  const perGlobalIndexClip = new Map<
    number,
    {
      pcm: Buffer;
      detail: VoiceLockTurnAlignmentDetail;
      qa: TurnQaStatus;
      qaReason?: string;
      speakerTrackStatus: "ok" | "failed";
      trackCrashed?: boolean;
    }
  >();

  let totalTtsCalls = 0;
  let totalAlignmentCalls = 0;
  let totalIdentityQaCalls = 0;
  let totalTtsWallMs = 0;
  let totalAlignWallMs = 0;
  const providersUsed = new Set<"google" | "cache" | "fake">();

  for (const out of workerOutputs) {
    speakerTracks.push(out.track);
    totalTtsCalls += out.ttsCallsUsed;
    totalAlignmentCalls += out.alignmentCallsUsed;
    totalIdentityQaCalls += out.identityQaCallsUsed;
    totalTtsWallMs += out.ttsWallTimeMs;
    totalAlignWallMs += out.alignmentWallTimeMs;
    if (out.provider) providersUsed.add(out.provider);
    for (const c of out.clipsByGlobalIndex) {
      perGlobalIndexClip.set(c.globalIndex, c);
    }
  }

  // 6. Restore ORIGINAL interleaved turn order & fit each turn to its timecode
  const turnsInOriginalOrder = onlySpeakerId
    ? rawInputTurns.filter((t) => t.speakerId === onlySpeakerId)
    : [...rawInputTurns].sort((a, b) => a.index - b.index);

  const finalTurns: BatchSynthesizedTurnResult[] = [];
  let runningEffectiveEndSec = 0;

  for (let seq = 0; seq < turnsInOriginalOrder.length; seq++) {
    const turn = turnsInOriginalOrder[seq];
    const entry = perGlobalIndexClip.get(turn.index);

    if (entry?.trackCrashed) {
      finalTurns.push({
        index: turn.index,
        id: turn.id,
        speakerId: turn.speakerId,
        speakerName: turn.speakerName,
        text: turn.text,
        pcm: Buffer.alloc(0),
        wavBase64: "",
        durationSec: 0,
        originalDurationSec: 0,
        dubbedDurationSec: 0,
        atempoApplied: 1,
        rephraseAttempts: 0,
        fitStepApplied: "failed",
        syncStatus: "overflow",
        slicingMethod: "speaker_track_error",
        generationMode: "voice_lock",
        lufsBefore: null,
        lufsAfter: null,
        sentStyle: entry.detail.sentStyle ?? "",
        sentText: entry.detail.sentText ?? turn.text,
        spokenText: "",
        qa: "failed",
        qaReason: entry.qaReason,
        needsShorten: false,
        subBlockIndex: 0,
      });
      continue;
    }

    const clipPcm = entry?.pcm || Buffer.alloc(Math.round(0.35 * PCM_BYTES_PER_SEC), 0);

    const origStart = typeof turn.startSec === "number" ? turn.startSec : 0;
    const incomingShiftSec =
      strictTimeWindow && seq > 0 && !onlySpeakerId
        ? Math.max(0, runningEffectiveEndSec + 0.08 - origStart)
        : 0;

    const fitted = await fitSlicedTurnToTimecode(
      clipPcm,
      turn,
      strictTimeWindow,
      incomingShiftSec
    );

    const effectiveStart =
      strictTimeWindow && seq > 0 && !onlySpeakerId
        ? Math.max(origStart, runningEffectiveEndSec + 0.08)
        : origStart;
    runningEffectiveEndSec = effectiveStart + fitted.dubbedDurationSec;

    const wavBuf = buildWav24k(fitted.pcm);
    const windowSec =
      typeof turn.startSec === "number" && typeof turn.endSec === "number" && turn.endSec > turn.startSec
        ? turn.endSec - turn.startSec
        : 0;
    const endedEarlierBySec =
      windowSec > 0
        ? Math.round((windowSec - (incomingShiftSec + fitted.dubbedDurationSec)) * 100) / 100
        : undefined;

    finalTurns.push({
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
      slicingMethod: entry?.detail.method || "missing_turn",
      generationMode: "voice_lock",
      lufsBefore: entry?.detail.lufsBefore ?? null,
      lufsAfter: entry?.detail.lufsAfter ?? null,
      sentStyle: entry?.detail.sentStyle ?? "",
      sentText: entry?.detail.sentText ?? turn.text,
      spokenText: entry?.detail.spokenText,
      qa: entry?.qa || "failed",
      qaReason: entry?.qaReason,
      needsShorten: fitted.needsShorten,
      subBlockIndex: 0,
      listenFlag: entry?.detail.listenFlag ?? false,
      listenReasons: entry?.detail.listenReasons ?? [],
      acousticMetrics: entry?.detail.acousticMetrics,
      endedEarlierBySec,
    });
  }

  let okCount = 0;
  let adjustedCount = 0;
  let overflowCount = 0;
  let qaOk = 0;
  let qaRetried = 0;
  let qaFailed = 0;
  let needsShortenCount = 0;

  for (const r of finalTurns) {
    if (r.syncStatus === "overflow") overflowCount++;
    else if (r.syncStatus === "adjusted") adjustedCount++;
    else okCount++;

    if (r.qa === "failed") qaFailed++;
    else if (r.qa === "retried") qaRetried++;
    else qaOk++;

    if (r.needsShorten) needsShortenCount++;
  }

  const identityQaPassed =
    speakerTracks.length > 0 && speakerTracks.every((st) => st.identityQa.passed);
  const overallSuccess =
    identityQaPassed && speakerTracks.every((st) => st.status === "ok") && qaFailed === 0;

  const providerSummary: VoiceLockExecutionResult["provider"] =
    providersUsed.size === 0
      ? "cache"
      : providersUsed.size === 1
        ? Array.from(providersUsed)[0]
        : "mixed";

  const quota = getTtsQuotaStatus();

  return {
    voiceLockMode: "full_speaker_tracks",
    overallSuccess,
    identityQaPassed,
    turns: finalTurns,
    speakerTracks,
    ttsCallsUsed: totalTtsCalls,
    alignmentCallsUsed: totalAlignmentCalls,
    identityQaCallsUsed: totalIdentityQaCalls,
    transcribeCallsUsed: totalAlignmentCalls,
    ttsWallTimeMs: totalTtsWallMs,
    alignWallTimeMs: totalAlignWallMs,
    provider: providerSummary,
    modeUsed: "voice_lock_full_speaker_tracks",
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

export async function synthesizeDialogueInVoiceLockMode(
  ai: GoogleGenAI,
  params: {
    turns: BatchInputTurn[];
    speakerMap: Map<string, ResolvedBatchSpeaker>;
    strictTimeWindow: boolean;
    useDeliveryEmotions?: boolean;
    pronunciationDictionary?: ReadonlyArray<Partial<PronunciationDictionaryEntry>> | null;
    bypassCache?: boolean;
    /** Optional: regenerate ONLY this speaker's full track (1 TTS call) */
    onlySpeakerId?: string;
    onSpeakerProgress?: (progress: VoiceLockSpeakerProgress) => void;
  }
): Promise<VoiceLockExecutionResult> {
  const plan = await validateVoiceLockPreflight(ai, params);
  return executePreparedVoiceLockPlan(ai, plan, {
    onSpeakerProgress: params.onSpeakerProgress,
  });
}

// =========================================================================
// PART 3: SELECTIVE TURN REGENERATION IN VOICE LOCK (SAME PERSISTENT VOICE)
// =========================================================================

export interface SelectiveTurnRegenItemResult {
  turnId: string;
  globalIndex: number;
  replaced: boolean;
  keptOldClip: boolean;
  rejectReason?: string;
  turn?: {
    id: string;
    index: number;
    speakerId: string;
    speakerName: string;
    voiceId: string;
    voiceType: SpeakerVoiceType;
    baseVoice: string;
    identityVersion: string;
    audioBase64: string;
    durationSeconds: number;
    originalDurationSec: number;
    dubbedDurationSec: number;
    atempoApplied: number;
    rephraseAttempts: number;
    syncStatus: string;
    startTime: number;
    endTime: number;
    shiftedStartBySec: number;
    fitStepApplied: string;
    slicingMethod: string;
    generationMode: "voice_lock";
    lufsBefore: number | null;
    lufsAfter: number | null;
    sentStyle: string;
    sentText: string;
    spokenText: string;
    qa: TurnQaStatus;
    qaReason?: string;
    needsShorten: boolean;
    listenFlag: boolean;
    listenReasons: string[];
    acousticMetrics?: SpeakerTurnAcousticMetrics;
    endedEarlierBySec?: number;
  };
}

export interface SelectiveTurnRegenResult {
  speakerId: string;
  speakerName: string;
  voiceId: string;
  voiceType: SpeakerVoiceType;
  identityVersion: string;
  ttsCallsUsed: number;
  alignmentCallsUsed: number;
  identityQaCallsUsed: number;
  contextTurnIds: string[];
  selectedTurnIds: string[];
  replacedCount: number;
  keptOldCount: number;
  results: SelectiveTurnRegenItemResult[];
  quotaRemaining: number;
  quotaLimit: number;
}

async function verifyRegeneratedClipsIdentityWithHydrogen(
  ai: GoogleGenAI,
  params: {
    speaker: ResolvedBatchSpeaker;
    validatedVoice: ValidatedStoredVoiceInfo;
    referencePcm: Buffer | null;
    newClips: Array<{ turnId: string; pcm: Buffer }>;
    fakeFault?: VoiceLockFakeFault | null;
  }
): Promise<{
  usedApiCall: boolean;
  perTurnOk: Map<string, { ok: boolean; reasonRu?: string }>;
}> {
  const { speaker, validatedVoice, referencePcm, newClips, fakeFault } = params;
  const perTurnOk = new Map<string, { ok: boolean; reasonRu?: string }>();

  if (isFakeDubbingTtsEnabled()) {
    const failAll = Boolean(fakeFault?.failIdentityQa);
    for (const c of newClips) {
      perTurnOk.set(c.turnId, {
        ok: !failAll,
        ...(failAll ? { reasonRu: "Голос нового дубля не совпал с эталоном ведущего (тест Identity QA)" } : {}),
      });
    }
    return { usedApiCall: false, perTurnOk };
  }

  let sampleWav16k: Buffer | null = null;
  if (validatedVoice.sampleAudioBytes && validatedVoice.sampleAudioBytes.length > 0) {
    const samplePcm24k = decodeAudioBytesToPcm24kMono(
      validatedVoice.sampleAudioBytes,
      validatedVoice.sampleAudioMimeType
    );
    sampleWav16k = buildCompact16kWavFromPcm24k(samplePcm24k);
  }
  const refWav16k =
    referencePcm && referencePcm.length > 0 ? buildCompact16kWavFromPcm24k(referencePcm) : null;

  const parts: any[] = [];
  if (sampleWav16k) {
    parts.push({ text: "REFERENCE 1 — STORED PERSISTENT VOICE SAMPLE:" });
    parts.push({ inlineData: { mimeType: "audio/wav", data: sampleWav16k.toString("base64") } });
  }
  if (refWav16k) {
    parts.push({ text: "REFERENCE 2 — EXISTING SPEAKER TRACK EXCERPT:" });
    parts.push({ inlineData: { mimeType: "audio/wav", data: refWav16k.toString("base64") } });
  }
  for (const c of newClips) {
    parts.push({ text: `REGENERATED CLIP turnId="${c.turnId}":` });
    parts.push({
      inlineData: {
        mimeType: "audio/wav",
        data: buildCompact16kWavFromPcm24k(c.pcm).toString("base64"),
      },
    });
  }

  parts.push({
    text: `You are verifying voice identity for selectively regenerated Uzbek clips of speaker "${speaker.speakerName}" (${speaker.gender}, persistent voiceId=${speaker.voiceId}).
Compare each REGENERATED CLIP against the REFERENCE audio(s).
Normal emotional inflection is allowed and is STILL the same speaker.
Mark matchesSpeaker=false ONLY if the regenerated clip sounds like a different person, switches gender, or drifts into an unnatural heavy announcer timbre.
Return strictly JSON with one item per turnId.`,
  });

  const resp = await ai.models.generateContent({
    model: DUBBING_MODELS_CONFIG.audioAlignmentModel,
    contents: [{ role: "user", parts }],
    config: {
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          clips: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                turnId: { type: Type.STRING },
                matchesSpeaker: { type: Type.BOOLEAN },
                reasonRu: { type: Type.STRING },
              },
              required: ["turnId", "matchesSpeaker"],
            },
          },
        },
        required: ["clips"],
      },
    },
  });

  const rawText = String(resp.text || "{}")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const parsed = JSON.parse(rawText);
  const arr = Array.isArray(parsed?.clips) ? parsed.clips : [];
  for (const item of arr) {
    const id = String(item?.turnId || "").trim();
    if (!id) continue;
    perTurnOk.set(id, {
      ok: item.matchesSpeaker === true,
      reasonRu: typeof item.reasonRu === "string" ? item.reasonRu.trim() : undefined,
    });
  }
  for (const c of newClips) {
    if (!perTurnOk.has(c.turnId)) {
      perTurnOk.set(c.turnId, { ok: false, reasonRu: "Проверка голоса не вернула ответ по этой реплике" });
    }
  }
  return { usedApiCall: true, perTurnOk };
}

/**
 * Regenerates 1 or more selected turns of ONE speaker in Voice Lock using:
 * - The SAME persistent `voice_...` ID
 * - EXACTLY ONE single-speaker TTS call with adjacent turns of THAT speaker as context
 * - Extracts ONLY the selected turns (leaving every other turn byte-for-byte untouched)
 * - Verifies alignment, text QA, loudness leveling (-18/-21 LUFS), and voice consistency vs existing speaker clips.
 * - If any check fails for a turn -> keeps the old clip and returns `keptOldClip: true, rejectReason`.
 */
export async function regenerateVoiceLockTurns(
  ai: GoogleGenAI,
  params: {
    allTurns: BatchInputTurn[];
    targetTurnIds: string[];
    speaker: ResolvedBatchSpeaker;
    existingSpeakerClips?: Record<
      string,
      { audioBase64?: string; lufsBefore?: number | null }
    >;
    useDeliveryEmotions?: boolean;
    pronunciationDictionary?: ReadonlyArray<Partial<PronunciationDictionaryEntry>> | null;
    fakeFault?: VoiceLockFakeFault | null;
  }
): Promise<SelectiveTurnRegenResult> {
  const {
    allTurns,
    targetTurnIds: rawTargetIds,
    speaker,
    existingSpeakerClips = {},
    useDeliveryEmotions = true,
    pronunciationDictionary,
    fakeFault: explicitFakeFault,
  } = params;

  const selectedIds = Array.from(
    new Set((rawTargetIds || []).map((id) => String(id || "").trim()).filter(Boolean))
  );
  if (selectedIds.length === 0) {
    throw new Error("Выберите хотя бы одну реплику для перегенерации.");
  }

  const turnById = new Map<string, BatchInputTurn>();
  for (const t of allTurns) turnById.set(t.id, t);

  const selectedTurns: BatchInputTurn[] = [];
  for (const id of selectedIds) {
    const found = turnById.get(id);
    if (!found) {
      throw new Error(`Реплика ${id} не найдена в текущем сценарии.`);
    }
    selectedTurns.push(found);
  }

  const distinctSpeakerIds = new Set(selectedTurns.map((t) => t.speakerId));
  if (distinctSpeakerIds.size > 1) {
    throw new Error(
      "Для точечной перегенерации выберите реплики только одного ведущего (нельзя смешивать двух ведущих в одном запросе)."
    );
  }
  const targetSpeakerId = selectedTurns[0].speakerId;
  if (speaker.speakerId !== targetSpeakerId) {
    throw new Error(
      `Выбранные реплики принадлежат спикеру ${targetSpeakerId}, а передан профиль ${speaker.speakerId}.`
    );
  }

  // Strictly require persistent voice_... ID
  const voiceType = resolveEffectiveVoiceType(speaker);
  const voiceId = String(speaker.voiceId || "").trim();
  const identityVersion = String(speaker.identityVersion || `${voiceId}-v1`).trim();
  if ((voiceType !== "prompted" && voiceType !== "replicated") || !isStoredVoiceId(voiceId)) {
    throw new Error(
      `Точечная перегенерация Voice Lock требует постоянный голос (voice_...) для спикера «${speaker.speakerName}» (получено "${voiceId}").`
    );
  }

  const validatedVoice = await validateStoredVoiceBeforeTts(ai, speaker, { forceFresh: true });
  if (!validatedVoice) {
    throw new Error(`Не удалось проверить сохранённый голос ${voiceId} для спикера «${speaker.speakerName}».`);
  }

  // Build single-speaker context window: every selected turn + its immediate prev/next turn of THIS speaker
  const speakerTurns = allTurns
    .filter((t) => t.speakerId === targetSpeakerId)
    .sort((a, b) => a.index - b.index);
  const selectedIdSet = new Set(selectedIds);

  const contextSpeakerIndices = new Set<number>();
  for (let k = 0; k < speakerTurns.length; k++) {
    if (selectedIdSet.has(speakerTurns[k].id)) {
      if (k - 1 >= 0) contextSpeakerIndices.add(k - 1);
      contextSpeakerIndices.add(k);
      if (k + 1 < speakerTurns.length) contextSpeakerIndices.add(k + 1);
    }
  }

  const sortedContextIndices = Array.from(contextSpeakerIndices).sort((a, b) => a - b);
  const contextTurns = sortedContextIndices.map((k) => speakerTurns[k]);

  const cleanDict = normalizePronunciationDictionary(pronunciationDictionary || []);
  const decimalStyle = DUBBING_MODELS_CONFIG.decimalPronunciationStyle || "butun";
  const gender: "male" | "female" = speaker.gender === "female" ? "female" : "male";

  const preparedTexts: string[] = [];
  const preparedStyles: string[] = [];
  for (const t of contextTurns) {
    const windowSec =
      typeof t.startSec === "number" && typeof t.endSec === "number" && t.endSec > t.startSec
        ? Math.max(0.5, t.endSec - t.startSec)
        : 0;
    const prepared = prepareTurnTextForTts({
      rawText: t.text,
      pronunciationDictionary: cleanDict,
      intonationRu: t.intonationRu,
      useDeliveryEmotions,
      windowSec,
      gapAfterSec: t.gapAfterSec,
      decimalStyle,
    });
    const finalText = stripLegacyPauseArtifacts(prepared.ttsText);
    const safeStyle = extractVoiceLockSafeEmotion(t.intonationRu, useDeliveryEmotions);
    if (!VOICE_LOCK_ALLOWED_STYLES.has(safeStyle)) {
      throw new Error(`Недопустимый стиль Voice Lock: "${safeStyle}"`);
    }
    preparedTexts.push(finalText);
    preparedStyles.push(safeStyle);
  }

  const fakeFault =
    explicitFakeFault ??
    (isFakeDubbingTtsEnabled() && voiceLockFakeFaultInjector
      ? voiceLockFakeFaultInjector({ speaker, turns: contextTurns })
      : null);

  const voiceConfig = buildSingleSpeakerVoiceConfig(speaker);
  const requestParts = contextTurns.map((_t, i) => ({
    text: preparedTexts[i],
    speechMetadata: { style: preparedStyles[i] },
  }));

  emitTtsPayloadObservation({
    channel: "google_voice_lock",
    voiceConfig,
    usedMultiSpeaker: false,
    speakerId: speaker.speakerId,
    voiceId,
    voiceType,
    identityVersion,
    parts: requestParts.map((p) => ({ text: p.text, style: p.speechMetadata.style })),
  });

  // EXACTLY ONE single-speaker TTS call with the same persistent voiceId
  let rawPcm: Buffer;
  let ttsCallsUsed = 0;
  if (isFakeDubbingTtsEnabled()) {
    const freq = gender === "female" ? 235 : 135;
    // Keep the SAME speakerKey (same synthetic voice pitch/timbre as baseline),
    // with a tiny +20ms duration delta so regenerated bytes/SHA-256 visibly differ from initial pass.
    const fakeBlock = generateSyntheticBlockPcm(
      preparedTexts.map((txt) => {
        const syl = Math.max(1, countSyllables(txt));
        return {
          syllables: syl,
          speakerKey: `${speaker.speakerId}_${freq}`,
          overrideDurationSec: Math.max(0.35, syl / 4.8) + 0.02,
        };
      }),
      0.45
    );
    rawPcm = fakeBlock.pcm;
    ttsCallsUsed = 1;
  } else {
    const resp = await ai.models.generateContent({
      model: DUBBING_MODELS_CONFIG.ttsDubbingModel,
      contents: [{ role: "user", parts: requestParts as any }],
      config: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig },
      },
    });
    ttsCallsUsed = 1;
    recordGoogleTtsCalls(1);

    const resParts = resp.candidates?.[0]?.content?.parts || [];
    const audioParts = resParts.filter((p: any) => typeof p?.inlineData?.data === "string");
    if (audioParts.length === 0) {
      throw new Error(
        `Gemini TTS вернул пустое аудио при точечной перегенерации спикера «${speaker.speakerName}» (${voiceId}).`
      );
    }
    const pause300ms = Buffer.alloc(Math.floor(PCM_SAMPLE_RATE * 0.3) * 2);
    const pieces = audioParts.map((ap: any) =>
      decodeAudioBytesToPcm24kMono(
        Buffer.from(ap.inlineData.data, "base64"),
        ap.inlineData.mimeType
      )
    );
    rawPcm =
      pieces.length > 1
        ? Buffer.concat(pieces.flatMap((buf, idx) => (idx === 0 ? [buf] : [pause300ms, buf])))
        : pieces[0];
  }

  // Align context block
  const aligned = await alignWholeSpeakerTrackWithHydrogen(ai, {
    rawPcm,
    speaker,
    turns: contextTurns.map((t, i) => ({
      turnId: t.id,
      globalIndex: t.index,
      text: preparedTexts[i],
      style: preparedStyles[i],
    })),
    fakeFault,
  });
  const alignmentCallsUsed = aligned.usedApiCall ? 1 : 0;

  const rawClipPcms: Buffer[] = [];
  const qaSlicedClips: Array<{
    pcm: Buffer;
    startMs: number;
    endMs: number;
    durationSec: number;
    method: string;
    spokenText?: string;
    detectedVoice?: "male" | "female" | "unknown";
    boundarySnapped?: boolean;
    boundaryIssue?: string;
  }> = [];

  let cursorMs = 0;
  for (let i = 0; i < contextTurns.length; i++) {
    const clip = aligned.clips[i];
    const row = aligned.rows[i];
    if (clip && row.found && clip.pcm.length > 0) {
      const trimmedPcm = trimSilenceEdgesPcm(clip.pcm);
      rawClipPcms.push(trimmedPcm);
      const sMs = Math.max(cursorMs, clip.startMs);
      const eMs = Math.max(sMs + 100, clip.endMs);
      qaSlicedClips.push({
        pcm: trimmedPcm,
        startMs: sMs,
        endMs: eMs,
        durationSec: Math.round((trimmedPcm.length / PCM_BYTES_PER_SEC) * 100) / 100,
        method: clip.method,
        spokenText: row.spokenText,
        detectedVoice: gender,
        boundarySnapped: row.boundarySnapped,
        boundaryIssue: row.boundaryIssue,
      });
      cursorMs = eMs;
    } else {
      const emptyFallback = Buffer.alloc(Math.round(0.35 * PCM_BYTES_PER_SEC), 0);
      rawClipPcms.push(emptyFallback);
      qaSlicedClips.push({
        pcm: emptyFallback,
        startMs: cursorMs,
        endMs: cursorMs + 350,
        durationSec: 0.35,
        method: "missing_turn",
        spokenText: row?.spokenText || "",
        detectedVoice: "unknown",
        boundarySnapped: false,
        boundaryIssue: row?.boundaryIssue || `missing_turn (${contextTurns[i].id})`,
      });
      cursorMs += 350;
    }
  }

  // Loudness leveling (-18 LUFS regular, -21 LUFS softly, ceiling -1.0 dBFS)
  const leveled = levelSubBlockClipsLoudness(
    rawClipPcms.map((pcm, i) => ({
      pcm,
      speaker: speaker.speakerId,
      style: preparedStyles[i],
    })),
    {
      sampleRate: PCM_SAMPLE_RATE,
      defaultTargetLufs: -18.0,
      quietlyTargetLufs: -21.0,
      ceilingDbfs: -1.0,
    }
  );
  const leveledPcms = leveled.map((l, i) => l?.pcm ?? rawClipPcms[i]);

  // Text + alignment QA on context block (+ batched Hydrogen re-transcription for any short/fast suspect clips)
  const expectedQaTurns: BatchInputTurn[] = contextTurns.map((t, i) => ({
    ...t,
    cleanSpeechText: preparedTexts[i],
    style: preparedStyles[i],
  }));
  const ctxClipRetrans = await verifySuspectTruncatedClipsWithHydrogen(ai, {
    speaker,
    turns: contextTurns.map((t, i) => ({
      turnIndex: i,
      turnId: t.id,
      expectedText: preparedTexts[i],
      pcm: leveledPcms[i],
      found: Boolean(aligned.rows[i]?.found),
      method: qaSlicedClips[i].method,
    })),
    fakeFault,
  });
  const singleSpeakerMap = new Map<string, ResolvedBatchSpeaker>([[speaker.speakerId, speaker]]);
  const qaEval = evaluateSubBlockQa({
    expectedTurns: expectedQaTurns,
    slicedClips: qaSlicedClips.map((c, i) => ({ ...c, pcm: leveledPcms[i] })),
    transcriptText: aligned.rows.map((r) => r.spokenText).filter(Boolean).join(" "),
    speakerMap: singleSpeakerMap,
    voiceLockMode: true,
    clipRetranscriptionResults: ctxClipRetrans.verdicts,
  });
  const badCtxIdxSet = new Set<number>(qaEval.badClipIndices || []);

  // Build baseline from existing OTHER clips of this speaker for acoustic & voice-identity verification
  const existingBaselineClips: Array<{
    turnId: string;
    globalIndex?: number;
    rawPcm: Buffer;
    lufsBefore?: number | null;
  }> = [];

  for (const st of speakerTurns) {
    if (selectedIdSet.has(st.id)) continue;
    const ext = existingSpeakerClips[st.id];
    const b64 = ext?.audioBase64 || st.rawTurn?.audioBase64;
    if (typeof b64 === "string" && b64.length > 64) {
      try {
        const rawBytes = Buffer.from(b64, "base64");
        const pcm = extractRawPcm24k(rawBytes);
        if (pcm.length > 0) {
          existingBaselineClips.push({
            turnId: st.id,
            globalIndex: st.index,
            rawPcm: pcm,
            lufsBefore:
              typeof ext?.lufsBefore === "number"
                ? ext.lufsBefore
                : typeof st.rawTurn?.lufsBefore === "number"
                  ? st.rawTurn.lufsBefore
                  : null,
          });
        }
      } catch {
        // Ignore unparseable legacy clip
      }
    }
  }

  // Extract ONLY the selected turns from the context block
  const selectedContextEntries = contextTurns
    .map((t, ctxIdx) => ({ turn: t, ctxIdx }))
    .filter(({ turn }) => selectedIdSet.has(turn.id));

  // Combine baseline + new selected clips to evaluate acoustic consistency against the speaker's existing voice
  const combinedForOutlier = [
    ...existingBaselineClips.map((c) => ({ ...c, isBaseline: true })),
    ...selectedContextEntries.map(({ turn, ctxIdx }) => ({
      turnId: turn.id,
      globalIndex: turn.index,
      rawPcm: rawClipPcms[ctxIdx],
      lufsBefore: leveled[ctxIdx]?.lufsBefore ?? null,
      isBaseline: false,
    })),
  ];

  const outlierAnalysis = analyzeSpeakerTurnAcousticsAndOutliers({
    clips: combinedForOutlier.map(({ isBaseline: _b, ...rest }) => rest),
    gender,
    baselineMask:
      existingBaselineClips.length >= 2 ? combinedForOutlier.map((c) => c.isBaseline) : undefined,
  });
  const outlierByTurnId = new Map<string, SpeakerTurnOutlierResult>();
  for (const r of outlierAnalysis.perTurn) {
    outlierByTurnId.set(r.turnId, r);
  }

  // Build up to 15s reference PCM from existing speaker clips for Hydrogen identity comparison
  let refExistingPcm: Buffer | null = null;
  if (existingBaselineClips.length > 0) {
    const maxRefBytes = 15 * PCM_BYTES_PER_SEC;
    const chunks: Buffer[] = [];
    let acc = 0;
    for (const c of existingBaselineClips) {
      if (acc >= maxRefBytes) break;
      const take = c.rawPcm.subarray(0, Math.min(c.rawPcm.length, maxRefBytes - acc));
      chunks.push(take);
      acc += take.length;
    }
    if (chunks.length > 0) refExistingPcm = Buffer.concat(chunks);
  }

  const candidateValidClips = selectedContextEntries
    .filter(
      ({ ctxIdx }) =>
        Boolean(aligned.rows[ctxIdx]?.found) &&
        qaSlicedClips[ctxIdx].method !== "missing_turn" &&
        !badCtxIdxSet.has(ctxIdx)
    )
    .map(({ turn, ctxIdx }) => ({
      turnId: turn.id,
      pcm: leveledPcms[ctxIdx],
    }));

  let identityQaCallsUsed = 0;
  let identityPerTurn = new Map<string, { ok: boolean; reasonRu?: string }>();
  if (candidateValidClips.length > 0) {
    const idCheck = await verifyRegeneratedClipsIdentityWithHydrogen(ai, {
      speaker,
      validatedVoice,
      referencePcm: refExistingPcm,
      newClips: candidateValidClips,
      fakeFault,
    });
    identityQaCallsUsed = idCheck.usedApiCall ? 1 : 0;
    identityPerTurn = idCheck.perTurnOk;
  }

  const results: SelectiveTurnRegenItemResult[] = [];
  let replacedCount = 0;
  let keptOldCount = 0;

  for (const { turn, ctxIdx } of selectedContextEntries) {
    const row = aligned.rows[ctxIdx];
    const isMissing = !row?.found || qaSlicedClips[ctxIdx].method === "missing_turn";
    const isQaBad = badCtxIdxSet.has(ctxIdx);
    const idVerdict = identityPerTurn.get(turn.id);
    const outlier = outlierByTurnId.get(turn.id);

    const rejectReasons: string[] = [];
    if (aligned.error) {
      rejectReasons.push(`Ошибка выравнивания: ${aligned.error}`);
    }
    if (isMissing) {
      rejectReasons.push(
        `Реплика не найдена при выравнивании (${row?.boundaryIssue || "missing_turn"})`
      );
    }
    if (isQaBad) {
      const reasons = qaEval.perClipReasons?.[ctxIdx] || [];
      rejectReasons.push(
        reasons.length > 0 ? `Ошибка QA текста/границ: ${reasons.join("; ")}` : "Ошибка QA клипа"
      );
    }
    if (idVerdict && !idVerdict.ok) {
      rejectReasons.push(
        idVerdict.reasonRu || "Новый дубль не прошёл проверку совпадения голоса (Identity QA)"
      );
    }
    if (
      existingBaselineClips.length >= 3 &&
      outlier &&
      (outlier.metrics.pitchDeltaSemitones >= 6.0 || outlier.metrics.mfccRatio >= 2.5)
    ) {
      rejectReasons.push(
        `Сильное расхождение акустики с остальными репликами ведущего (${outlier.listenReasons.join(", ") || "pitch/MFCC"})`
      );
    }

    if (rejectReasons.length > 0) {
      keptOldCount++;
      results.push({
        turnId: turn.id,
        globalIndex: turn.index,
        replaced: false,
        keptOldClip: true,
        rejectReason: rejectReasons.join("; "),
      });
      continue;
    }

    const fitted = await fitSlicedTurnToTimecode(leveledPcms[ctxIdx], turn, true, 0);
    const wavBuf = buildWav24k(fitted.pcm);
    const startTime = typeof turn.startSec === "number" ? turn.startSec : 0;
    const windowSec =
      typeof turn.startSec === "number" && typeof turn.endSec === "number" && turn.endSec > turn.startSec
        ? turn.endSec - turn.startSec
        : 0;
    const endedEarlierBySec =
      windowSec > 0
        ? Math.round((windowSec - fitted.dubbedDurationSec) * 100) / 100
        : undefined;

    replacedCount++;
    results.push({
      turnId: turn.id,
      globalIndex: turn.index,
      replaced: true,
      keptOldClip: false,
      turn: {
        id: turn.id,
        index: turn.index,
        speakerId: turn.speakerId,
        speakerName: turn.speakerName,
        voiceId,
        voiceType,
        baseVoice: speaker.baseVoice,
        identityVersion,
        audioBase64: wavBuf.toString("base64"),
        durationSeconds: fitted.dubbedDurationSec,
        originalDurationSec: fitted.originalDurationSec,
        dubbedDurationSec: fitted.dubbedDurationSec,
        atempoApplied: fitted.atempoApplied,
        rephraseAttempts: 0,
        syncStatus: fitted.syncStatus,
        startTime,
        endTime: Math.round((startTime + fitted.dubbedDurationSec) * 100) / 100,
        shiftedStartBySec: 0,
        fitStepApplied: fitted.fitStepApplied,
        slicingMethod: qaSlicedClips[ctxIdx].method,
        generationMode: "voice_lock",
        lufsBefore: leveled[ctxIdx]?.lufsBefore ?? null,
        lufsAfter: leveled[ctxIdx]?.lufsAfter ?? null,
        sentStyle: preparedStyles[ctxIdx],
        sentText: preparedTexts[ctxIdx],
        spokenText: row?.spokenText || "",
        qa: "ok",
        needsShorten: fitted.needsShorten,
        listenFlag: outlier?.listenFlag ?? false,
        listenReasons: outlier?.listenReasons ?? [],
        acousticMetrics: outlier?.metrics,
        endedEarlierBySec,
      },
    });
  }

  const quota = getTtsQuotaStatus();

  return {
    speakerId: speaker.speakerId,
    speakerName: speaker.speakerName,
    voiceId,
    voiceType,
    identityVersion,
    ttsCallsUsed,
    alignmentCallsUsed,
    identityQaCallsUsed,
    contextTurnIds: contextTurns.map((t) => t.id),
    selectedTurnIds: selectedIds,
    replacedCount,
    keptOldCount,
    results,
    quotaRemaining: quota.remaining,
    quotaLimit: quota.limit,
  };
}
