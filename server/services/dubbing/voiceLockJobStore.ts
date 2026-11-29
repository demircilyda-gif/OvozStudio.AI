import crypto from "crypto";
import fs from "fs";
import path from "path";
import express, { type Request, type Response, type RequestHandler } from "express";
import type { GoogleGenAI } from "@google/genai";
import {
  type BatchInputTurn,
  type ResolvedBatchSpeaker,
  type SpeakerVoiceType,
  isStoredVoiceId,
} from "./batchDialogueEngine.ts";
import { normalizePronunciationDictionary } from "../../../src/utils/pronunciationDictionary.ts";
import { sanitizeBaseStyle } from "../../../src/utils/dubbingStyle.ts";
import {
  validateVoiceLockPreflight,
  executePreparedVoiceLockPlan,
  regenerateVoiceLockTurns,
  type VoiceLockSpeakerProgress,
  type VoiceLockExecutionResult,
} from "./voiceLockEngine.ts";

const VOICE_LOCK_JOBS_ROOT = path.resolve(process.cwd(), "data", "voice-lock-jobs");
const JOB_ID_REGEX = /^vljob_[a-f0-9]{16,48}$/;
const JOB_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const MAX_CLIPS_RESPONSE_BYTES = 8 * 1024 * 1024; // 8 MB hard cap
const DEFAULT_CLIPS_RESPONSE_BYTES = 7_500_000; // 7.5 MB default (< 8 MB with JSON overhead)
const MIN_CLIPS_RESPONSE_BYTES = 256 * 1024; // 256 KB floor

export type VoiceLockJobStatus = "running" | "done" | "failed";

export interface VoiceLockCompactSpeakerTrack {
  speakerId: string;
  speakerName: string;
  gender: "male" | "female";
  voiceType: SpeakerVoiceType;
  voiceId: string;
  identityVersion: string;
  cacheKey: string;
  fromCache: boolean;
  cacheHit: boolean;
  status: "ok" | "failed";
  failureReasons: string[];
  warnings: string[];
  badClipIndices: number[];
  error?: string;
  turnCount: number;
  turnsCount: number;
  okTurns: number;
  failedTurns: number;
  partsSentCount: number;
  rawDurationSec: number;
  ttsCallsUsed: number;
  ttsCalls: number;
  alignmentCallsUsed: number;
  identityQaCallsUsed: number;
  acoustics: VoiceLockExecutionResult["speakerTracks"][number]["acoustics"];
  identityQa: VoiceLockExecutionResult["speakerTracks"][number]["identityQa"];
}

export interface VoiceLockJobRecord {
  jobId: string;
  uid: string;
  userEmail: string;
  status: VoiceLockJobStatus;
  progress: number;
  overallSuccess: boolean;
  partialSuccess: boolean;
  identityQaPassed: boolean;
  totalTurns: number;
  regenerateSpeakerId?: string;
  totalVideoDurationSec?: number;
  masterAudioMode: string;
  ttsCallsUsed: number;
  alignmentCallsUsed: number;
  identityQaCallsUsed: number;
  transcribeCallsUsed: number;
  provider?: string;
  modeUsed: string;
  stats?: VoiceLockExecutionResult["stats"];
  speakerProgress: VoiceLockSpeakerProgress[];
  speakerTracks: VoiceLockCompactSpeakerTrack[];
  error?: string | null;
  creditsRemaining?: number;
  quotaRemaining?: number;
  quotaLimit?: number;
  createdAt: number;
  updatedAt: number;
}

export interface VoiceLockRouterDeps {
  getAiClient: () => GoogleGenAI;
  requireAuth: RequestHandler;
  requireCreditBalance: (costOrFn: number | ((req: any) => number)) => RequestHandler;
  isEmailAdmin: (email?: string | null) => boolean;
  resolveSpeakerVoiceProfile: (
    speakerId: string,
    turn: any,
    host1Voice: any,
    host2Voice: any,
    speakerVoicesMap?: Record<string, any>,
    preferSpeakerSettingsOverTurn?: boolean
  ) => {
    voiceId: string;
    voiceType: SpeakerVoiceType;
    identityVersion: string;
    baseVoice: string;
    speakerName: string;
    gender: "female" | "male";
    baseSpeechStyle: string;
  };
  jobsRootDir?: string;
}

function getJobsRootDir(overrideDir?: string): string {
  const dir = overrideDir ? path.resolve(overrideDir) : VOICE_LOCK_JOBS_ROOT;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveSafeJobDir(jobId: string, rootDir: string): string | null {
  if (!JOB_ID_REGEX.test(jobId)) return null;
  const base = path.resolve(rootDir);
  const candidate = path.resolve(base, jobId);
  if (!candidate.startsWith(base + path.sep)) return null;
  return candidate;
}

function resolveSafeTurnFile(jobDir: string, turnIndex: number): string | null {
  if (!Number.isInteger(turnIndex) || turnIndex < 0 || turnIndex > 100000) return null;
  const turnsDir = path.resolve(jobDir, "turns");
  const fileName = `turn_${String(turnIndex).padStart(5, "0")}.json`;
  const candidate = path.resolve(turnsDir, fileName);
  if (!candidate.startsWith(turnsDir + path.sep)) return null;
  return candidate;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), "utf8");
  fs.renameSync(tmpPath, filePath);
}

function compactSpeakerTrack(
  st: VoiceLockExecutionResult["speakerTracks"][number]
): VoiceLockCompactSpeakerTrack {
  return {
    speakerId: st.speakerId,
    speakerName: st.speakerName,
    gender: st.gender,
    voiceType: st.voiceType,
    voiceId: st.voiceId,
    identityVersion: st.identityVersion,
    cacheKey: st.cacheKey,
    fromCache: st.fromCache,
    cacheHit: st.fromCache,
    status: st.status,
    failureReasons: st.failureReasons,
    warnings: st.warnings || [],
    badClipIndices: st.badClipIndices || [],
    error: st.failureReasons.length > 0 ? st.failureReasons.join("; ") : undefined,
    turnCount: st.turnCount,
    turnsCount: st.turnCount,
    okTurns: typeof st.okTurns === "number" ? st.okTurns : st.turnCount,
    failedTurns: typeof st.failedTurns === "number" ? st.failedTurns : 0,
    partsSentCount: st.partsSentCount,
    rawDurationSec: st.rawDurationSec,
    ttsCallsUsed: st.ttsCallsUsed,
    ttsCalls: st.ttsCallsUsed,
    alignmentCallsUsed: st.alignmentCallsUsed,
    identityQaCallsUsed: st.identityQaCallsUsed,
    acoustics: st.acoustics,
    identityQa: st.identityQa,
  };
}

function pruneExpiredJobs(rootDir: string, memoryMap: Map<string, VoiceLockJobRecord>): void {
  const now = Date.now();
  for (const [id, rec] of memoryMap.entries()) {
    if (rec.status !== "running" && now - rec.updatedAt > JOB_TTL_MS) {
      memoryMap.delete(id);
    }
  }
  try {
    if (!fs.existsSync(rootDir)) return;
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !JOB_ID_REGEX.test(entry.name)) continue;
      const jobDir = resolveSafeJobDir(entry.name, rootDir);
      if (!jobDir) continue;
      const statusFile = path.join(jobDir, "status.json");
      let mtime = 0;
      try {
        const st = fs.statSync(fs.existsSync(statusFile) ? statusFile : jobDir);
        mtime = st.mtimeMs;
      } catch {
        continue;
      }
      if (now - mtime > JOB_TTL_MS) {
        fs.rmSync(jobDir, { recursive: true, force: true });
        memoryMap.delete(entry.name);
      }
    }
  } catch {
    // Non-fatal background cleanup
  }
}

export function createVoiceLockRouter(deps: VoiceLockRouterDeps): express.Router {
  const router = express.Router();
  const rootDir = getJobsRootDir(deps.jobsRootDir);
  const jobsMemory = new Map<string, VoiceLockJobRecord>();

  const persistStatus = (record: VoiceLockJobRecord) => {
    record.updatedAt = Date.now();
    jobsMemory.set(record.jobId, record);
    const jobDir = resolveSafeJobDir(record.jobId, rootDir);
    if (jobDir) {
      try {
        writeJsonAtomic(path.join(jobDir, "status.json"), record);
      } catch (err) {
        console.error(`[VOICE LOCK JOB ${record.jobId}] Failed to persist status.json:`, err);
      }
    }
  };

  const loadJobRecord = (jobId: string): VoiceLockJobRecord | null => {
    const jobDir = resolveSafeJobDir(jobId, rootDir);
    if (!jobDir) return null;
    const mem = jobsMemory.get(jobId);
    if (mem) return mem;
    const statusPath = path.join(jobDir, "status.json");
    if (!fs.existsSync(statusPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(statusPath, "utf8")) as VoiceLockJobRecord;
      if (parsed && parsed.jobId === jobId) {
        jobsMemory.set(jobId, parsed);
        return parsed;
      }
    } catch {
      return null;
    }
    return null;
  };

  const assertJobAccess = (req: Request, res: Response, job: VoiceLockJobRecord): boolean => {
    const reqUid = String((req as any).uid || "");
    const reqEmail = String((req as any).userEmail || "");
    if (job.uid && reqUid && job.uid === reqUid) return true;
    if (deps.isEmailAdmin(reqEmail)) return true;
    res.status(403).json({ error: "Нет доступа к этой задаче Voice Lock" });
    return false;
  };

  // =========================================================================
  // POST /api/podcast/voice-lock/start
  // Validates voices & pre-flight (< 2s) and immediately returns { jobId }.
  // =========================================================================
  router.post(
    "/start",
    deps.requireCreditBalance((req: any) =>
      Math.max(1, Math.ceil((req.body?.turns?.length || 2) / 3))
    ),
    async (req: Request, res: Response) => {
      try {
        pruneExpiredJobs(rootDir, jobsMemory);

        const {
          turns = [],
          host1Voice = {},
          host2Voice = {},
          speakerVoices = {},
          speakers: rawSpeakersInput,
          useDeliveryEmotions = true,
          pronunciationDictionary: rawPronunciationDictionary = [],
          masterAudioMode = "time_aligned",
          regenerateSpeakerId,
          totalVideoDurationSec,
          totalTimelineSec,
          bypassCache = false,
        } = req.body || {};

        if (!Array.isArray(turns) || turns.length === 0) {
          return res.status(400).json({
            error: "Список реплик (turns) пуст.",
            message_ru: "Список реплик (turns) пуст.",
          });
        }

        if (masterAudioMode !== "time_aligned") {
          return res.status(400).json({
            error:
              "Режим Voice Lock (full_speaker_tracks) работает только для сценария с точными таймкодами (time_aligned).",
            message_ru:
              "Режим Voice Lock (full_speaker_tracks) работает только для сценария с точными таймкодами (time_aligned).",
          });
        }

        const missingTimecodeIdx = turns.findIndex(
          (t: any) => typeof t?.startSec !== "number" || !Number.isFinite(t.startSec)
        );
        if (missingTimecodeIdx !== -1) {
          const msg = `Ошибка синхронизации таймкодов: у реплики #${missingTimecodeIdx + 1} отсутствует точный таймкод начала (startSec).`;
          return res.status(400).json({ error: msg, message_ru: msg });
        }

        const mergedSpeakerVoices: Record<string, any> = {
          ...(speakerVoices && typeof speakerVoices === "object" ? speakerVoices : {}),
        };
        if (Array.isArray(rawSpeakersInput)) {
          for (const sp of rawSpeakersInput) {
            const spId = sp?.speakerId || sp?.id;
            if (spId) {
              mergedSpeakerVoices[spId] = { ...(mergedSpeakerVoices[spId] || {}), ...sp };
            }
          }
        } else if (rawSpeakersInput && typeof rawSpeakersInput === "object") {
          for (const [k, v] of Object.entries(rawSpeakersInput)) {
            mergedSpeakerVoices[k] = { ...(mergedSpeakerVoices[k] || {}), ...(v as any) };
          }
        }

        const cleanPronunciationDict = normalizePronunciationDictionary(rawPronunciationDictionary);
        const effectiveUseDeliveryEmotions = useDeliveryEmotions !== false;
        const resolvedTotalVideoDurationSec =
          Number(totalVideoDurationSec ?? totalTimelineSec) > 0
            ? Number(totalVideoDurationSec ?? totalTimelineSec)
            : undefined;

        // Build speakerMap ALWAYS prioritizing speaker settings (host1Voice / host2Voice / speakerVoices)
        // over stale turn.voiceId so toggling Voice Lock or changing voices always applies cleanly.
        const speakerMap = new Map<string, ResolvedBatchSpeaker>();
        const batchInputTurns: BatchInputTurn[] = turns.map((turn: any, i: number) => {
          const speakerKey = String(turn.speakerId || "HOST_1");
          const resolved = deps.resolveSpeakerVoiceProfile(
            speakerKey,
            turn,
            host1Voice,
            host2Voice,
            mergedSpeakerVoices,
            true // preferSpeakerSettingsOverTurn = true
          );

          const customEntry =
            mergedSpeakerVoices[speakerKey] ||
            (speakerKey === "HOST_1" ? host1Voice : speakerKey === "HOST_2" ? host2Voice : null) ||
            {};
          const hostFallback =
            speakerKey === "HOST_1" ? host1Voice : speakerKey === "HOST_2" ? host2Voice : null;

          const replicatedCfg =
            customEntry?.replicatedVoiceConfig || turn?.replicatedVoiceConfig || undefined;
          const isPersistent =
            resolved.voiceType === "prompted" ||
            resolved.voiceType === "replicated" ||
            isStoredVoiceId(resolved.voiceId) ||
            Boolean(replicatedCfg?.voiceSampleAudio);
          const speakerBaseStyle = sanitizeBaseStyle(
            customEntry?.baseStyle ?? hostFallback?.baseStyle,
            resolved.gender
          );

          if (!speakerMap.has(speakerKey)) {
            speakerMap.set(speakerKey, {
              speakerId: speakerKey,
              speakerName: resolved.speakerName,
              baseVoice: resolved.baseVoice,
              voiceId: resolved.voiceId,
              voiceType: resolved.voiceType,
              identityVersion: resolved.identityVersion,
              gender: resolved.gender,
              isCloned: isPersistent,
              replicatedVoiceConfig: replicatedCfg,
              baseSpeechStyle: speakerBaseStyle,
            });
          }

          const rawText = String(turn.text || "").trim() || "...";
          const nextStartSec =
            typeof turn.nextTurnStartSec === "number"
              ? turn.nextTurnStartSec
              : i + 1 < turns.length && typeof turns[i + 1]?.startSec === "number"
                ? turns[i + 1].startSec
                : resolvedTotalVideoDurationSec && resolvedTotalVideoDurationSec > (turn.endSec || 0)
                  ? resolvedTotalVideoDurationSec
                  : turn.endSec || 0;
          const gapAfterSec =
            typeof turn.gapAfterSec === "number" && turn.gapAfterSec >= 0
              ? turn.gapAfterSec
              : typeof turn.endSec === "number"
                ? Math.max(0, Math.round((nextStartSec - turn.endSec) * 100) / 100)
                : 0;

          return {
            id: String(turn.id || `turn-${i}`),
            index: i,
            speakerId: speakerKey,
            speakerName: String(turn.speakerName || resolved.speakerName),
            text: rawText,
            cleanSpeechText: rawText,
            style: "",
            startSec: typeof turn.startSec === "number" ? turn.startSec : undefined,
            endSec: typeof turn.endSec === "number" ? turn.endSec : undefined,
            gapAfterSec,
            emotion: turn.emotion,
            intonationRu: turn.intonationRu,
            originalTextRu: turn.originalTextRu || turn.originalText,
            speakerGender: resolved.gender,
            sceneTitle: turn.sceneTitle || turn.chapter || undefined,
            inlineTags: turn.inlineTags,
            plannedSubBlockIndex:
              typeof turn.plannedSubBlockIndex === "number" &&
              Number.isFinite(turn.plannedSubBlockIndex)
                ? turn.plannedSubBlockIndex
                : undefined,
            rawTurn: turn,
          };
        });

        const orderedSpeakerMap = new Map<string, ResolvedBatchSpeaker>(
          Array.from(speakerMap.entries()).sort(([a], [b]) => {
            if (a === "HOST_1") return -1;
            if (b === "HOST_1") return 1;
            if (a === "HOST_2") return -1;
            if (b === "HOST_2") return 1;
            return a.localeCompare(b);
          })
        );

        const onlySpeakerId =
          typeof regenerateSpeakerId === "string" && regenerateSpeakerId.trim()
            ? regenerateSpeakerId.trim()
            : undefined;

        const ai = deps.getAiClient();

        // Fast pre-flight: checks same-gender/distinct voices, persistent voice_... IDs,
        // stored voices in parallel, and < 600s / < 7500 tokens before returning jobId.
        const plan = await validateVoiceLockPreflight(ai, {
          turns: batchInputTurns,
          speakerMap: orderedSpeakerMap,
          strictTimeWindow: true,
          useDeliveryEmotions: effectiveUseDeliveryEmotions,
          pronunciationDictionary: cleanPronunciationDict,
          bypassCache: Boolean(bypassCache),
          onlySpeakerId,
        });

        const jobId = `vljob_${crypto.randomBytes(12).toString("hex")}`;
        const jobDir = resolveSafeJobDir(jobId, rootDir);
        if (!jobDir) {
          return res.status(500).json({ error: "Не удалось создать рабочую папку задачи." });
        }
        fs.mkdirSync(path.join(jobDir, "turns"), { recursive: true });

        const initialSpeakerProgress: VoiceLockSpeakerProgress[] = plan.jobs.map((j) => ({
          speakerId: j.speakerId,
          speakerName: j.speaker.speakerName,
          gender: j.speaker.gender === "female" ? "female" : "male",
          voiceId: j.voiceId,
          identityVersion: j.identityVersion,
          stage: "validating_voice",
          progress: 10,
          statusTextRu: "Голос проверен, запуск озвучки…",
          turnsCount: j.turns.length,
        }));

        const targetTurnCount = onlySpeakerId
          ? batchInputTurns.filter((t) => t.speakerId === onlySpeakerId).length
          : batchInputTurns.length;

        const record: VoiceLockJobRecord = {
          jobId,
          uid: String((req as any).uid || "anonymous"),
          userEmail: String((req as any).userEmail || ""),
          status: "running",
          progress: 10,
          overallSuccess: false,
          partialSuccess: false,
          identityQaPassed: false,
          totalTurns: targetTurnCount,
          regenerateSpeakerId: onlySpeakerId,
          totalVideoDurationSec: resolvedTotalVideoDurationSec,
          masterAudioMode: "time_aligned",
          ttsCallsUsed: 0,
          alignmentCallsUsed: 0,
          identityQaCallsUsed: 0,
          transcribeCallsUsed: 0,
          modeUsed: "voice_lock_full_speaker_tracks",
          speakerProgress: initialSpeakerProgress,
          speakerTracks: [],
          error: null,
          creditsRemaining: (req as any).userBalance,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };

        persistStatus(record);

        const deductCreditsFn =
          typeof (req as any).deductCredits === "function" ? (req as any).deductCredits : null;

        // Launch background synthesis ONLY AFTER the HTTP response has flushed to the client,
        // guaranteeing POST /start returns immediately (< 2s) even if audio processing starts synchronously.
        const runBackground = async () => {
          try {
            const vlResult = await executePreparedVoiceLockPlan(ai, plan, {
              onSpeakerProgress: (spProg) => {
                const idx = record.speakerProgress.findIndex(
                  (p) => p.speakerId === spProg.speakerId
                );
                if (idx >= 0) {
                  record.speakerProgress[idx] = spProg;
                } else {
                  record.speakerProgress.push(spProg);
                }
                const avg =
                  record.speakerProgress.reduce((acc, p) => acc + (p.progress || 0), 0) /
                  Math.max(1, record.speakerProgress.length);
                record.progress = Math.max(10, Math.min(95, Math.round(avg)));
                persistStatus(record);
              },
            });

            // Persist each turn clip individually to disk so GET /clips/:jobId streams
            // bounded <= 8 MB chunks without loading the whole video into memory.
            for (let seq = 0; seq < vlResult.turns.length; seq++) {
              const r = vlResult.turns[seq];
              const orig = batchInputTurns[r.index]?.rawTurn || {};
              const spMeta = orderedSpeakerMap.get(r.speakerId);
              const startTime = typeof orig.startSec === "number" ? orig.startSec : 0;

              const turnPayload = {
                ...orig,
                id: r.id,
                index: r.index,
                speakerId: r.speakerId,
                speakerName: r.speakerName,
                voiceId: spMeta?.voiceId,
                voiceType: spMeta?.voiceType,
                baseVoice: spMeta?.baseVoice,
                identityVersion: spMeta?.identityVersion,
                audioBase64: r.wavBase64,
                durationSeconds: r.dubbedDurationSec,
                originalDurationSec: r.originalDurationSec,
                dubbedDurationSec: r.dubbedDurationSec,
                atempoApplied: r.atempoApplied,
                rephraseAttempts: r.rephraseAttempts,
                syncStatus: r.syncStatus,
                startTime,
                endTime: Math.round((startTime + r.dubbedDurationSec) * 100) / 100,
                shiftedStartBySec: 0,
                fitStepApplied: r.fitStepApplied,
                slicingMethod: r.slicingMethod,
                generationMode: "voice_lock",
                lufsBefore: r.lufsBefore,
                lufsAfter: r.lufsAfter,
                sentStyle: r.sentStyle,
                sentText: r.sentText,
                spokenText: r.spokenText,
                qa: r.qa,
                qaReason: r.qaReason,
                needsShorten: r.needsShorten,
                listenFlag: Boolean(r.listenFlag),
                listenReasons: r.listenReasons || [],
                acousticMetrics: r.acousticMetrics,
                endedEarlierBySec: r.endedEarlierBySec,
                subBlockIndex: 0,
                synthesisFailed: r.qa === "failed" || !r.wavBase64,
              };

              const turnFile = resolveSafeTurnFile(jobDir, seq);
              if (turnFile) {
                writeJsonAtomic(turnFile, turnPayload);
              }
            }

            const compactTracks = vlResult.speakerTracks.map(compactSpeakerTrack);
            const okTrackCount = compactTracks.filter((t) => t.status === "ok").length;
            const hasAnySurvivingClips = vlResult.turns.some(
              (t) => typeof t.wavBase64 === "string" && t.wavBase64.length > 0
            );

            if (okTrackCount > 0 && deductCreditsFn) {
              try {
                record.creditsRemaining = await deductCreditsFn();
              } catch {
                // Non-fatal credit ledger error
              }
            }

            record.totalTurns = vlResult.turns.length;
            record.overallSuccess = vlResult.overallSuccess;
            record.partialSuccess = !vlResult.overallSuccess && hasAnySurvivingClips;
            record.identityQaPassed = vlResult.identityQaPassed;
            record.ttsCallsUsed = vlResult.ttsCallsUsed;
            record.alignmentCallsUsed = vlResult.alignmentCallsUsed;
            record.identityQaCallsUsed = vlResult.identityQaCallsUsed;
            record.transcribeCallsUsed = vlResult.transcribeCallsUsed;
            record.provider = vlResult.provider;
            record.stats = vlResult.stats;
            record.speakerTracks = compactTracks;
            record.quotaRemaining = vlResult.quotaRemaining;
            record.quotaLimit = vlResult.quotaLimit;
            record.progress = 100;

            const failedTrackMsgs = compactTracks
              .filter((t) => t.status === "failed")
              .map((t) => `${t.speakerName}: ${t.error || "ошибка трека"}`);

            if (hasAnySurvivingClips) {
              record.status = "done";
              record.error = failedTrackMsgs.length > 0 ? failedTrackMsgs.join(" | ") : null;
            } else {
              record.status = "failed";
              record.error =
                failedTrackMsgs.length > 0
                  ? failedTrackMsgs.join(" | ")
                  : "Не удалось озвучить ни один трек Voice Lock.";
            }

            persistStatus(record);
          } catch (bgErr: any) {
            const msg = String(bgErr?.message || bgErr || "Внутренняя ошибка задачи Voice Lock");
            console.error(`[VOICE LOCK JOB ${jobId}] Background failure:`, msg);
            record.status = "failed";
            record.progress = 100;
            record.overallSuccess = false;
            record.error = msg;
            record.speakerProgress = record.speakerProgress.map((sp) =>
              sp.stage === "done" || sp.stage === "failed"
                ? sp
                : { ...sp, stage: "failed", progress: 100, statusTextRu: msg, error: msg }
            );
            persistStatus(record);
          }
        };

        res.once("finish", () => {
          setTimeout(() => {
            void runBackground();
          }, 15);
        });

        // Respond immediately (< 2s)
        return res.json({
          jobId: record.jobId,
          status: record.status,
          progress: record.progress,
          totalTurns: record.totalTurns,
          speakerProgress: record.speakerProgress,
        });
      } catch (err: any) {
        const msg = String(err?.message || "Ошибка запуска Voice Lock");
        const isClientValidationError =
          /нужен второй постоянный голос|постоянный сохранённый голос|таймкод|Превышен лимит|разные постоянные голоса|спикер|Список реплик|не найден/i.test(
            msg
          );
        return res.status(isClientValidationError ? 400 : 500).json({
          error: msg,
          message_ru: msg,
        });
      }
    }
  );

  // =========================================================================
  // GET /api/podcast/voice-lock/status/:jobId
  // Lightweight polling endpoint (< 50 KB).
  // =========================================================================
  router.get("/status/:jobId", deps.requireAuth, (req: Request, res: Response) => {
    const jobId = String(req.params.jobId || "").trim();
    if (!JOB_ID_REGEX.test(jobId)) {
      return res.status(400).json({ error: "Некорректный идентификатор задачи Voice Lock." });
    }
    const job = loadJobRecord(jobId);
    if (!job) {
      return res.status(404).json({ error: "Задача Voice Lock не найдена или истекла." });
    }
    if (!assertJobAccess(req, res, job)) return;

    return res.json({
      jobId: job.jobId,
      status: job.status,
      progress: job.progress,
      overallSuccess: job.overallSuccess,
      partialSuccess: job.partialSuccess,
      identityQaPassed: job.identityQaPassed,
      totalTurns: job.totalTurns,
      regenerateSpeakerId: job.regenerateSpeakerId,
      totalVideoDurationSec: job.totalVideoDurationSec,
      ttsCallsUsed: job.ttsCallsUsed,
      alignmentCallsUsed: job.alignmentCallsUsed,
      identityQaCallsUsed: job.identityQaCallsUsed,
      transcribeCallsUsed: job.transcribeCallsUsed,
      provider: job.provider,
      modeUsed: job.modeUsed,
      stats: job.stats,
      speakerProgress: job.speakerProgress,
      speakerTracks: job.speakerTracks,
      error: job.error || null,
      creditsRemaining: job.creditsRemaining,
      quotaRemaining: job.quotaRemaining,
      quotaLimit: job.quotaLimit,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    });
  });

  // =========================================================================
  // GET /api/podcast/voice-lock/clips/:jobId?offset=0&maxBytes=7500000
  // Streams synthesized turn clips in chunks strictly <= 8 MB per response.
  // =========================================================================
  router.get("/clips/:jobId", deps.requireAuth, (req: Request, res: Response) => {
    const jobId = String(req.params.jobId || "").trim();
    if (!JOB_ID_REGEX.test(jobId)) {
      return res.status(400).json({ error: "Некорректный идентификатор задачи Voice Lock." });
    }
    const job = loadJobRecord(jobId);
    if (!job) {
      return res.status(404).json({ error: "Задача Voice Lock не найдена или истекла." });
    }
    if (!assertJobAccess(req, res, job)) return;

    if (job.status === "running") {
      return res.status(409).json({ error: "Задача Voice Lock ещё выполняется." });
    }

    const jobDir = resolveSafeJobDir(jobId, rootDir);
    if (!jobDir) {
      return res.status(404).json({ error: "Файлы задачи Voice Lock не найдены." });
    }

    const rawOffset = Number(req.query.offset ?? 0);
    const offset =
      Number.isInteger(rawOffset) && rawOffset >= 0 ? Math.min(rawOffset, job.totalTurns) : 0;

    const rawMaxBytes = Number(req.query.maxBytes ?? DEFAULT_CLIPS_RESPONSE_BYTES);
    const effectiveMaxBytes = Number.isFinite(rawMaxBytes)
      ? Math.max(MIN_CLIPS_RESPONSE_BYTES, Math.min(MAX_CLIPS_RESPONSE_BYTES, Math.floor(rawMaxBytes)))
      : DEFAULT_CLIPS_RESPONSE_BYTES;

    // Reserve 4 KB envelope overhead so final serialized JSON response stays strictly <= effectiveMaxBytes (<= 8 MB)
    const ENVELOPE_OVERHEAD_BYTES = 4096;
    const budgetBytes = Math.max(64 * 1024, effectiveMaxBytes - ENVELOPE_OVERHEAD_BYTES);

    const turns: any[] = [];
    let accumulatedBytes = 0;
    let cursor = offset;

    while (cursor < job.totalTurns) {
      const turnFile = resolveSafeTurnFile(jobDir, cursor);
      if (!turnFile || !fs.existsSync(turnFile)) {
        cursor++;
        continue;
      }
      const rawJsonStr = fs.readFileSync(turnFile, "utf8");
      const itemBytes = Buffer.byteLength(rawJsonStr, "utf8") + 2; // comma + framing

      if (turns.length > 0 && accumulatedBytes + itemBytes > budgetBytes) {
        break;
      }

      try {
        turns.push(JSON.parse(rawJsonStr));
      } catch {
        // Skip corrupt turn entry safely
      }
      accumulatedBytes += itemBytes;
      cursor++;

      if (accumulatedBytes >= budgetBytes) {
        break;
      }
    }

    const hasMore = cursor < job.totalTurns;

    return res.json({
      jobId: job.jobId,
      offset,
      returnedCount: turns.length,
      nextOffset: cursor,
      totalTurns: job.totalTurns,
      hasMore,
      chunkBytes: accumulatedBytes,
      turns,
    });
  });

  // =========================================================================
  // POST /api/podcast/voice-lock/regenerate-turns
  // Part 3: Selective regeneration of 1 or multiple turns of ONE speaker using
  // the SAME persistent voice_... ID in EXACTLY 1 TTS call (with adjacent context).
  // =========================================================================
  router.post(
    "/regenerate-turns",
    deps.requireCreditBalance((req: any) =>
      Math.max(1, Math.min(5, Array.isArray(req.body?.targetTurnIds) ? req.body.targetTurnIds.length : 1))
    ),
    async (req: Request, res: Response) => {
      try {
        const {
          turns = [],
          targetTurnIds = [],
          host1Voice = {},
          host2Voice = {},
          speakerVoices = {},
          existingSpeakerClips = {},
          useDeliveryEmotions = true,
          pronunciationDictionary: rawPronunciationDictionary = [],
        } = req.body || {};

        if (!Array.isArray(turns) || turns.length === 0) {
          return res.status(400).json({ error: "Список реплик (turns) пуст." });
        }
        if (!Array.isArray(targetTurnIds) || targetTurnIds.length === 0) {
          return res.status(400).json({ error: "Выберите хотя бы одну реплику для перегенерации." });
        }

        const cleanTargetIds = Array.from(
          new Set(targetTurnIds.map((id: any) => String(id || "").trim()).filter(Boolean))
        );
        if (cleanTargetIds.length === 0) {
          return res.status(400).json({ error: "Выберите хотя бы одну реплику для перегенерации." });
        }
        if (cleanTargetIds.length > 25) {
          return res.status(400).json({
            error: "За один запрос точечной перегенерации можно выбрать не более 25 реплик одного ведущего.",
          });
        }

        const cleanPronunciationDict = normalizePronunciationDictionary(rawPronunciationDictionary);
        const mergedSpeakerVoices: Record<string, any> = {
          ...(speakerVoices && typeof speakerVoices === "object" ? speakerVoices : {}),
        };

        const batchInputTurns: BatchInputTurn[] = turns.map((turn: any, i: number) => {
          const speakerKey = String(turn.speakerId || "HOST_1");
          const resolved = deps.resolveSpeakerVoiceProfile(
            speakerKey,
            turn,
            host1Voice,
            host2Voice,
            mergedSpeakerVoices,
            true // prioritize speaker settings over stale turn.voiceId
          );
          const rawText = String(turn.text || "").trim() || "...";
          const nextStartSec =
            typeof turn.nextTurnStartSec === "number"
              ? turn.nextTurnStartSec
              : i + 1 < turns.length && typeof turns[i + 1]?.startSec === "number"
                ? turns[i + 1].startSec
                : turn.endSec || 0;
          const gapAfterSec =
            typeof turn.gapAfterSec === "number" && turn.gapAfterSec >= 0
              ? turn.gapAfterSec
              : typeof turn.endSec === "number"
                ? Math.max(0, Math.round((nextStartSec - turn.endSec) * 100) / 100)
                : 0;

          return {
            id: String(turn.id || `turn-${i}`),
            index: i,
            speakerId: speakerKey,
            speakerName: String(turn.speakerName || resolved.speakerName),
            text: rawText,
            cleanSpeechText: rawText,
            style: "",
            startSec: typeof turn.startSec === "number" ? turn.startSec : undefined,
            endSec: typeof turn.endSec === "number" ? turn.endSec : undefined,
            gapAfterSec,
            emotion: turn.emotion,
            intonationRu: turn.intonationRu,
            originalTextRu: turn.originalTextRu || turn.originalText,
            speakerGender: resolved.gender,
            sceneTitle: turn.sceneTitle || turn.chapter || undefined,
            inlineTags: turn.inlineTags,
            rawTurn: turn,
          };
        });

        // Validate all targetTurnIds belong to ONE speaker
        const byId = new Map(batchInputTurns.map((t) => [t.id, t]));
        const targetSpeakerIds = new Set<string>();
        for (const id of cleanTargetIds) {
          const found = byId.get(id);
          if (!found) {
            return res.status(400).json({ error: `Реплика ${id} не найдена в сценарии.` });
          }
          targetSpeakerIds.add(found.speakerId);
        }
        if (targetSpeakerIds.size !== 1) {
          return res.status(400).json({
            error: "Для точечной перегенерации выберите реплики только одного ведущего.",
          });
        }

        const targetSpeakerId = Array.from(targetSpeakerIds)[0];
        const sampleTurn = byId.get(cleanTargetIds[0])!.rawTurn;
        const resolved = deps.resolveSpeakerVoiceProfile(
          targetSpeakerId,
          sampleTurn,
          host1Voice,
          host2Voice,
          mergedSpeakerVoices,
          true
        );
        const customEntry =
          mergedSpeakerVoices[targetSpeakerId] ||
          (targetSpeakerId === "HOST_1" ? host1Voice : targetSpeakerId === "HOST_2" ? host2Voice : null) ||
          {};
        const hostFallback =
          targetSpeakerId === "HOST_1" ? host1Voice : targetSpeakerId === "HOST_2" ? host2Voice : null;

        const speaker: ResolvedBatchSpeaker = {
          speakerId: targetSpeakerId,
          speakerName: resolved.speakerName,
          baseVoice: resolved.baseVoice,
          voiceId: resolved.voiceId,
          voiceType: resolved.voiceType,
          identityVersion: resolved.identityVersion,
          gender: resolved.gender,
          isCloned:
            resolved.voiceType === "prompted" ||
            resolved.voiceType === "replicated" ||
            isStoredVoiceId(resolved.voiceId),
          replicatedVoiceConfig: customEntry?.replicatedVoiceConfig,
          baseSpeechStyle: sanitizeBaseStyle(
            customEntry?.baseStyle ?? hostFallback?.baseStyle,
            resolved.gender
          ),
        };

        const ai = deps.getAiClient();
        const result = await regenerateVoiceLockTurns(ai, {
          allTurns: batchInputTurns,
          targetTurnIds: cleanTargetIds,
          speaker,
          existingSpeakerClips:
            existingSpeakerClips && typeof existingSpeakerClips === "object"
              ? existingSpeakerClips
              : {},
          useDeliveryEmotions: useDeliveryEmotions !== false,
          pronunciationDictionary: cleanPronunciationDict,
        });

        let creditsRemaining = (req as any).userBalance;
        if (result.replacedCount > 0 && typeof (req as any).deductCredits === "function") {
          try {
            creditsRemaining = await (req as any).deductCredits();
          } catch {
            // Non-fatal credit ledger error
          }
        }

        return res.json({
          ...result,
          creditsRemaining,
        });
      } catch (err: any) {
        const msg = String(err?.message || "Ошибка точечной перегенерации Voice Lock");
        const isClientErr =
          /Выберите|не найдена|одного ведущего|постоянный голос|не удалось проверить/i.test(msg);
        return res.status(isClientErr ? 400 : 500).json({
          error: msg,
          message_ru: msg,
        });
      }
    }
  );

  return router;
}
