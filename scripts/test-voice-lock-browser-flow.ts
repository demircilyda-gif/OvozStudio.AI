/**
 * Browser-Flow HTTP End-to-End Automated Test Suite for Voice Lock (DUBBING_FAKE_TTS=1, 0 live TTS calls).
 *
 * Verifies every requirement for Cloud Run-safe browser execution:
 *  1. Tiggo 8 (79 turns, 523s):
 *     - POST /api/podcast/voice-lock/start returns < 2s with jobId;
 *     - GET /status/:jobId polls until done;
 *     - GET /clips/:jobId streams clips in <= 8 MB chunks;
 *     - Every HTTP response < 25 MB;
 *     - Exact 2 TTS calls; 79 turns;
 *     - Client-side stitchDialogueTurnsClient produces exact 523s master WAV.
 *  2. Synthetic 11-minute script (660s, 110 turns, 2 speakers):
 *     - Every HTTP response < 25 MB (clips <= 8 MB across chunks);
 *     - Exact 2 TTS calls; 110 turns;
 *     - Client-side stitched master WAV has exact 660s duration.
 *  3. Voice resolution on import & toggle:
 *     - Import with Voice Lock OFF then toggle ON -> voice_din40bswsfcy & voice_jobdfz42xizz on ALL turns;
 *     - Import with Voice Lock ON -> preserves M2/F1 (does NOT overwrite with built-in voices);
 *     - Server uses host1Voice/host2Voice over stale turn.voiceId ("Charon"/"Kore").
 *  4. Same-gender speakers (2 male / 2 female):
 *     - Never assigns the same voice to both;
 *     - Rejects BEFORE TTS (0 TTS calls) with exact Russian error message.
 *  5. Ready WAV upload (24 kHz mono 16-bit PCM, 0 TTS calls):
 *     - Valid WAV accepted, non-24kHz / stereo rejected;
 *     - Warning with BOTH durations emitted when |wavDur - videoDur| > 0.5s.
 *  6. Parallel speaker crash isolation (Promise.all):
 *     - When speaker 2 crashes/throws, speaker 1 still completes, saves to cache, and remains downloadable.
 *  7. Security checks:
 *     - Cross-user access to /status/:jobId and /clips/:jobId returns HTTP 403;
 *     - Invalid/traversal jobId returns HTTP 400.
 */

import assert from "assert";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import { execFileSync } from "child_process";
import express from "express";
import { parseReadyScript, pickBuiltInVoiceForGender } from "../src/utils/readyScriptParser.ts";
import {
  AZIZ_VOICE_LOCK_M2,
  VERONIKA_VOICE_LOCK_F1,
  PREBUILT_VOICE_PROFILES,
} from "../src/data/voices.ts";
import { stitchDialogueTurnsClient } from "../src/utils/clientMasterStitcher.ts";
import {
  validateReadyMasterWav,
  validateVoiceLockSpeakerPair,
  applyVoiceLockToggleToSpeakersAndTurns,
  resolveVoicesForImportedScript,
  computeShortTurnInfo,
  applyVideoMetadataDuration,
  applyScriptImportDuration,
  resolveMasterVideoDurationSec,
} from "../src/utils/voiceLockClientHelpers.ts";
import {
  isStoredVoiceId,
  setTtsPayloadObserverForTesting,
  type SpeakerVoiceType,
  type TtsPayloadObservation,
} from "../server/services/dubbing/batchDialogueEngine.ts";
import {
  setVoiceLockFakeFaultInjectorForTesting,
  analyzeSpeakerTurnAcousticsAndOutliers,
  buildContiguousTrackWindows,
} from "../server/services/dubbing/voiceLockEngine.ts";
import { createVoiceLockRouter } from "../server/services/dubbing/voiceLockJobStore.ts";
import {
  buildWav24k,
  extractRawPcm24k,
  trimSilenceEdgesPcm,
  slicePcmByAlignmentSegments,
  generateSyntheticTurnPcm,
  PCM_SAMPLE_RATE,
  PCM_BYTES_PER_SEC,
} from "../server/services/dubbing/batchAudioSlicer.ts";
import {
  muxDubbedAudioWithVideoFile,
  suggestLongerTurnOptionsViaLlm,
} from "../server/services/verbatimStoryboardService.ts";
import { resolveFfmpegPath } from "../server/utils/ffmpegBinary.ts";

process.env.DUBBING_FAKE_TTS = "1";
// Этот набор проверяет режим отката (один запрос на спикера). Режим частей: test-voice-lock-chunks.ts
process.env.VOICE_LOCK_CHUNKED ??= "0";

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  "scripts",
  "fixtures",
  "01_tiggo_8_hybrid_uz_dublyaj_v4.txt"
);

const MAX_RESPONSE_BYTES = 25 * 1024 * 1024; // 25 MB hard ceiling
const MAX_CLIPS_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB clip chunk ceiling

function testResolveSpeakerVoiceProfile(
  speakerId: string,
  turn: any,
  host1Voice: any = {},
  host2Voice: any = {},
  speakerVoicesMap: Record<string, any> = {},
  preferSpeakerSettingsOverTurn: boolean = false
): {
  voiceId: string;
  voiceType: SpeakerVoiceType;
  identityVersion: string;
  baseVoice: string;
  speakerName: string;
  gender: "female" | "male";
  baseSpeechStyle: string;
} {
  const customEntry =
    speakerVoicesMap[speakerId] ||
    (speakerId === "HOST_1" ? host1Voice : speakerId === "HOST_2" ? host2Voice : null) ||
    {};

  const explicitGender: "female" | "male" =
    customEntry.gender === "female" || customEntry.gender === "male"
      ? customEntry.gender
      : turn?.speakerGender === "female"
        ? "female"
        : "male";

  const speakerSettingsVoiceId = customEntry.voiceId || customEntry.id;
  const rawVoiceId = String(
    (preferSpeakerSettingsOverTurn
      ? speakerSettingsVoiceId || turn?.voiceId
      : turn?.voiceId || speakerSettingsVoiceId) ||
      (explicitGender === "female" ? "Kore" : "Charon")
  ).trim();

  const voiceType: SpeakerVoiceType = isStoredVoiceId(rawVoiceId)
    ? customEntry?.voiceType === "replicated"
      ? "replicated"
      : "prompted"
    : "prebuilt";

  const baseVoice = String(
    (preferSpeakerSettingsOverTurn
      ? customEntry.baseVoice || turn?.baseVoice
      : turn?.baseVoice || customEntry.baseVoice) ||
      (explicitGender === "female" ? "Kore" : "Charon")
  ).trim();

  const identityVersion = String(
    customEntry?.identityVersion ||
      (rawVoiceId === AZIZ_VOICE_LOCK_M2.id
        ? AZIZ_VOICE_LOCK_M2.identityVersion
        : rawVoiceId === VERONIKA_VOICE_LOCK_F1.id
          ? VERONIKA_VOICE_LOCK_F1.identityVersion
          : `${rawVoiceId}-v1`)
  );

  return {
    voiceId: rawVoiceId,
    voiceType,
    identityVersion,
    baseVoice,
    speakerName: String(turn?.speakerName || customEntry.name || speakerId),
    gender: explicitGender,
    baseSpeechStyle: "",
  };
}

function buildCustomWavHeader(params: {
  sampleRate: number;
  numChannels: number;
  bitsPerSample: number;
  durationSec: number;
}): Uint8Array {
  const { sampleRate, numChannels, bitsPerSample, durationSec } = params;
  const bytesPerSample = bitsPerSample / 8;
  const dataBytes = Math.round(sampleRate * durationSec) * numChannels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes, 0);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28);
  buf.writeUInt16LE(numChannels * bytesPerSample, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function fetchJsonChecked(
  url: string,
  init: RequestInit = {},
  maxAllowedBytes = MAX_RESPONSE_BYTES
): Promise<{ status: number; byteLength: number; elapsedMs: number; json: any }> {
  const t0 = Date.now();
  const res = await fetch(url, init);
  const rawText = await res.text();
  const elapsedMs = Date.now() - t0;
  const byteLength = Buffer.byteLength(rawText, "utf8");
  assert(
    byteLength <= maxAllowedBytes,
    `HTTP response exceeded limit: ${byteLength} bytes > ${maxAllowedBytes} bytes for ${url}`
  );
  assert(elapsedMs < 60_000, `HTTP request exceeded 60s timeout (${elapsedMs}ms) for ${url}`);
  const json = rawText ? JSON.parse(rawText) : {};
  return { status: res.status, byteLength, elapsedMs, json };
}

async function pollUntilSettled(
  baseUrl: string,
  jobId: string,
  authHeader: string
): Promise<any> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { status, json } = await fetchJsonChecked(
      `${baseUrl}/api/podcast/voice-lock/status/${encodeURIComponent(jobId)}`,
      { headers: { Authorization: authHeader } },
      512 * 1024 // status payload must always be compact (< 512 KB)
    );
    assert.strictEqual(status, 200, `Unexpected status HTTP ${status}: ${JSON.stringify(json)}`);
    if (json.status === "done" || json.status === "failed") {
      return json;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out polling job ${jobId}`);
}

async function downloadAllClipsChecked(
  baseUrl: string,
  jobId: string,
  authHeader: string,
  maxBytesParam = 7_500_000
): Promise<{ turns: any[]; chunksCount: number; maxChunkBytes: number }> {
  const allTurns: any[] = [];
  let offset = 0;
  let chunksCount = 0;
  let maxChunkBytes = 0;

  while (true) {
    const { status, byteLength, json } = await fetchJsonChecked(
      `${baseUrl}/api/podcast/voice-lock/clips/${encodeURIComponent(jobId)}?offset=${offset}&maxBytes=${maxBytesParam}`,
      { headers: { Authorization: authHeader } },
      MAX_CLIPS_CHUNK_BYTES
    );
    assert.strictEqual(status, 200, `Clips HTTP ${status}: ${JSON.stringify(json)}`);
    chunksCount++;
    if (byteLength > maxChunkBytes) maxChunkBytes = byteLength;

    const batch = Array.isArray(json.turns) ? json.turns : [];
    allTurns.push(...batch);

    if (!json.hasMore || typeof json.nextOffset !== "number" || json.nextOffset <= offset) {
      break;
    }
    offset = json.nextOffset;
  }

  return { turns: allTurns, chunksCount, maxChunkBytes };
}

function buildSynthetic11MinTurns(): any[] {
  const turns: any[] = [];
  const totalTurns = 110;
  for (let i = 0; i < totalTurns; i++) {
    const isHost1 = i % 2 === 0;
    const startSec = i * 6;
    const endSec = Math.min(659, startSec + 4.8);
    turns.push({
      id: `syn-${i + 1}`,
      speakerId: isHost1 ? "HOST_1" : "HOST_2",
      speakerName: isHost1 ? "Азиз" : "Вероника",
      speakerGender: isHost1 ? "male" : "female",
      startSec,
      endSec,
      intonationRu: i % 5 === 0 ? "С лёгкой улыбкой" : "Спокойно, ровно",
      text: isHost1
        ? `Aziz navbatdagi avtomobil sinovida ${i + 1}-raqamli muhim detalni tushuntiradi.`
        : `Veronika bu jihat haydovchi uchun kundalik yo'lda qanchalik qulayligini aytadi, qism ${i + 1}.`,
    });
  }
  return turns;
}

async function runTests() {
  const tmpJobsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ovozstudio-vl-jobs-"));
  const app = express();
  app.use(express.json({ limit: "25mb" }));

  // Test auth middleware simulating user uid from Bearer token ("Bearer uid:user-a")
  const mockAuth: express.RequestHandler = (req, res, next) => {
    const auth = String(req.headers.authorization || "");
    const m = auth.match(/^Bearer\s+uid:([a-zA-Z0-9_-]+)$/);
    if (!m) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    (req as any).uid = m[1];
    (req as any).userEmail = `${m[1]}@test.local`;
    (req as any).userBalance = 1000;
    (req as any).deductCredits = async () => 990;
    return next();
  };

  const mockCredits = () => mockAuth;

  app.use(
    "/api/podcast/voice-lock",
    createVoiceLockRouter({
      getAiClient: () => ({}) as any,
      requireAuth: mockAuth,
      requireCreditBalance: mockCredits,
      isEmailAdmin: (email) => email === "admin@test.local",
      resolveSpeakerVoiceProfile: testResolveSpeakerVoiceProfile,
      jobsRootDir: tmpJobsDir,
    })
  );

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address();
  assert(addr && typeof addr === "object", "Failed to bind test HTTP server");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const authUserA = "Bearer uid:user-a";
  const authUserB = "Bearer uid:user-b";

  const observations: TtsPayloadObservation[] = [];
  setTtsPayloadObserverForTesting((obs) => observations.push(obs));

  let passed = 0;
  try {
    // =========================================================================
    // TEST 1: Tiggo 8 Full Browser Flow (POST /start < 2s -> /status -> /clips <= 8 MB -> client stitch 523s)
    // =========================================================================
    {
      const rawTiggo = fs.readFileSync(FIXTURE_PATH, "utf-8");
      const parsedTiggo = parseReadyScript(rawTiggo);
      assert.strictEqual(parsedTiggo.ok, true, "Tiggo 8 fixture must parse cleanly");
      assert.strictEqual(parsedTiggo.turns.length, 79, "Tiggo 8 must have 79 turns");

      // Deliberately inject STALE built-in voiceId ("Charon"/"Kore") onto turns
      // to verify server ALWAYS prioritizes host1Voice/host2Voice over turn.voiceId!
      const sp1 = parsedTiggo.speakers.find((s) => s.speakerId === "HOST_1")!;
      const sp2 = parsedTiggo.speakers.find((s) => s.speakerId === "HOST_2")!;
      const staleTurns = parsedTiggo.turns.map((t) => ({
        ...t,
        voiceId: t.speakerGender === "female" ? "Kore" : "Charon",
        baseVoice: t.speakerGender === "female" ? "Kore" : "Charon",
        voiceType: "prebuilt",
      }));

      const host1Voice =
        sp1.gender === "male"
          ? {
              voiceId: AZIZ_VOICE_LOCK_M2.id,
              voiceType: "prompted",
              identityVersion: AZIZ_VOICE_LOCK_M2.identityVersion,
              baseVoice: "Charon",
              gender: "male",
              name: sp1.name,
            }
          : {
              voiceId: VERONIKA_VOICE_LOCK_F1.id,
              voiceType: "prompted",
              identityVersion: VERONIKA_VOICE_LOCK_F1.identityVersion,
              baseVoice: "Kore",
              gender: "female",
              name: sp1.name,
            };
      const host2Voice =
        sp2.gender === "male"
          ? {
              voiceId: AZIZ_VOICE_LOCK_M2.id,
              voiceType: "prompted",
              identityVersion: AZIZ_VOICE_LOCK_M2.identityVersion,
              baseVoice: "Charon",
              gender: "male",
              name: sp2.name,
            }
          : {
              voiceId: VERONIKA_VOICE_LOCK_F1.id,
              voiceType: "prompted",
              identityVersion: VERONIKA_VOICE_LOCK_F1.identityVersion,
              baseVoice: "Kore",
              gender: "female",
              name: sp2.name,
            };

      observations.length = 0;
      const startRes = await fetchJsonChecked(`${baseUrl}/api/podcast/voice-lock/start`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authUserA,
        },
        body: JSON.stringify({
          turns: staleTurns,
          host1Voice,
          host2Voice,
          masterAudioMode: "time_aligned",
          totalVideoDurationSec: 523,
          bypassCache: true,
        }),
      });

      assert.strictEqual(startRes.status, 200, `POST /start failed: ${JSON.stringify(startRes.json)}`);
      assert(startRes.elapsedMs < 2000, `POST /start took ${startRes.elapsedMs}ms (>= 2000ms limit)`);
      assert(typeof startRes.json.jobId === "string" && startRes.json.jobId.startsWith("vljob_"));

      const finalStatus = await pollUntilSettled(baseUrl, startRes.json.jobId, authUserA);
      assert.strictEqual(finalStatus.status, "done", `Expected done, got ${JSON.stringify(finalStatus)}`);
      assert.strictEqual(finalStatus.overallSuccess, true, "Tiggo 8 overallSuccess should be true");
      assert.strictEqual(finalStatus.ttsCallsUsed, 2, `Expected exact 2 TTS calls, got ${finalStatus.ttsCallsUsed}`);
      assert.strictEqual(finalStatus.totalTurns, 79, `Expected 79 turns, got ${finalStatus.totalTurns}`);

      // Verify server used M2 & F1 from host1Voice/host2Voice, NOT stale turn.voiceId ("Charon"/"Kore")
      const observedVoiceIds = new Set(observations.map((o) => o.voiceId));
      assert(observedVoiceIds.has(AZIZ_VOICE_LOCK_M2.id), "Expected Aziz M2 voiceId in TTS observation");
      assert(observedVoiceIds.has(VERONIKA_VOICE_LOCK_F1.id), "Expected Veronika F1 voiceId in TTS observation");
      assert(!observedVoiceIds.has("Charon") && !observedVoiceIds.has("Kore"), "Stale prebuilt voices leaked!");

      const { turns: clips, chunksCount, maxChunkBytes } = await downloadAllClipsChecked(
        baseUrl,
        startRes.json.jobId,
        authUserA
      );
      assert.strictEqual(clips.length, 79, `Expected 79 downloaded clips, got ${clips.length}`);
      assert(maxChunkBytes <= MAX_CLIPS_CHUNK_BYTES, `Clip chunk exceeded 8 MB: ${maxChunkBytes}`);

      // Stitch locally in browser to exact 523s video duration
      const stitched = stitchDialogueTurnsClient({
        turns: clips,
        masterAudioMode: "time_aligned",
        totalVideoDurationSec: 523,
      });
      assert(
        Math.abs(stitched.totalDurationSeconds - 523) <= 0.05,
        `Expected Tiggo 8 stitched master === 523s, got ${stitched.totalDurationSeconds}s`
      );
      console.log(
        `✅ [1/7] Tiggo 8 HTTP Flow: POST /start=${startRes.elapsedMs}ms (<2s), TTS=${finalStatus.ttsCallsUsed}, clips=${clips.length} in ${chunksCount} chunk(s) (max ${(maxChunkBytes / 1024 / 1024).toFixed(2)} MB <= 8 MB), master=${stitched.totalDurationSeconds}s`
      );
      passed++;

      // =========================================================================
      // TEST 7 (inline with active jobId): Security ownership & path traversal checks
      // =========================================================================
      const forbiddenStatus = await fetchJsonChecked(
        `${baseUrl}/api/podcast/voice-lock/status/${encodeURIComponent(startRes.json.jobId)}`,
        { headers: { Authorization: authUserB } }
      );
      assert.strictEqual(forbiddenStatus.status, 403, "Cross-user /status must return 403");

      const forbiddenClips = await fetchJsonChecked(
        `${baseUrl}/api/podcast/voice-lock/clips/${encodeURIComponent(startRes.json.jobId)}`,
        { headers: { Authorization: authUserB } }
      );
      assert.strictEqual(forbiddenClips.status, 403, "Cross-user /clips must return 403");

      const badJobIdRes = await fetchJsonChecked(
        `${baseUrl}/api/podcast/voice-lock/status/${encodeURIComponent("..%2F..%2Fetc%2Fpasswd")}`,
        { headers: { Authorization: authUserA } }
      );
      assert.strictEqual(badJobIdRes.status, 400, "Invalid/traversal jobId must return 400");
      console.log("✅ [7/10] Security: cross-user 403 & invalid jobId 400 verified");
      passed++;

      // =========================================================================
      // TEST 8 (Part 3): Selective 3-Turn Regeneration of ONE Speaker via HTTP
      // - Exact 1 TTS call with the SAME persistent voiceId
      // - Adjacent turns of that speaker included as context
      // - All other 76 clips byte-for-byte identical (SHA-256)
      // - Failed Identity QA keeps old clip and returns rejectReason
      // - Mixed speakers rejected BEFORE TTS (0 TTS calls)
      // =========================================================================
      {
        const sha256 = (s: string) => crypto.createHash("sha256").update(s || "").digest("hex");
        const beforeHashes = new Map<string, string>();
        for (const c of clips) beforeHashes.set(c.id, sha256(c.audioBase64));

        // Pick 3 turns of Veronika (female speaker)
        const femaleSpeakerId = sp1.gender === "female" ? "HOST_1" : "HOST_2";
        const maleSpeakerId = femaleSpeakerId === "HOST_1" ? "HOST_2" : "HOST_1";
        const femaleClips = clips.filter((c) => c.speakerId === femaleSpeakerId);
        const maleClips = clips.filter((c) => c.speakerId === maleSpeakerId);
        const targetIds = [femaleClips[3].id, femaleClips[10].id, femaleClips[20].id];

        const existingSpeakerClips: Record<string, { audioBase64: string; lufsBefore?: number | null }> = {};
        for (const fc of femaleClips.slice(0, 6)) {
          if (!targetIds.includes(fc.id)) {
            existingSpeakerClips[fc.id] = { audioBase64: fc.audioBase64, lufsBefore: fc.lufsBefore };
          }
        }

        const lightweightTurns = staleTurns.map(({ audioBase64: _a, ...rest }: any) => rest);
        observations.length = 0;

        const regenRes = await fetchJsonChecked(
          `${baseUrl}/api/podcast/voice-lock/regenerate-turns`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: authUserA,
            },
            body: JSON.stringify({
              turns: lightweightTurns,
              targetTurnIds: targetIds,
              host1Voice,
              host2Voice,
              existingSpeakerClips,
              useDeliveryEmotions: true,
            }),
          }
        );

        assert.strictEqual(regenRes.status, 200, `Selective regen failed: ${JSON.stringify(regenRes.json)}`);
        assert.strictEqual(regenRes.json.ttsCallsUsed, 1, "Selective 3-turn regen must use EXACTLY 1 TTS call");
        assert.strictEqual(regenRes.json.voiceId, VERONIKA_VOICE_LOCK_F1.id, "Must use same persistent voiceId");
        assert.strictEqual(regenRes.json.replacedCount, 3, `Expected 3 replaced turns, got ${regenRes.json.replacedCount}`);
        assert.strictEqual(regenRes.json.keptOldCount, 0);
        assert.strictEqual(observations.length, 1, "Expected exactly 1 TTS payload observation");
        assert(
          regenRes.json.contextTurnIds.length > 3,
          `Expected adjacent context turns included (>3), got ${regenRes.json.contextTurnIds.length}`
        );

        // Merge ONLY the 3 returned turns into clips -> ALL OTHER 76 clips must stay byte-for-byte identical
        const returnedMap = new Map<string, any>();
        for (const item of regenRes.json.results) {
          assert.strictEqual(item.replaced, true);
          assert.strictEqual(item.keptOldClip, false);
          assert(typeof item.turn?.audioBase64 === "string" && item.turn.audioBase64.length > 100);
          returnedMap.set(item.turnId, item.turn);
        }
        assert.strictEqual(returnedMap.size, 3);

        const mergedAfterRegen = clips.map((c) => (returnedMap.has(c.id) ? { ...c, ...returnedMap.get(c.id) } : c));
        let unchangedCount = 0;
        let changedCount = 0;
        for (const c of mergedAfterRegen) {
          const prevHash = beforeHashes.get(c.id)!;
          const nextHash = sha256(c.audioBase64);
          if (targetIds.includes(c.id)) {
            assert.notStrictEqual(prevHash, nextHash, `Selected turn ${c.id} should have newly generated audio`);
            changedCount++;
          } else {
            assert.strictEqual(prevHash, nextHash, `Non-selected turn ${c.id} MUST remain byte-for-byte identical`);
            unchangedCount++;
          }
        }
        assert.strictEqual(changedCount, 3);
        assert.strictEqual(unchangedCount, 76);

        // Verify failed Identity QA keeps old clip & returns rejectReason
        setVoiceLockFakeFaultInjectorForTesting(() => ({ failIdentityQa: true }));
        const failQaRes = await fetchJsonChecked(
          `${baseUrl}/api/podcast/voice-lock/regenerate-turns`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: authUserA,
            },
            body: JSON.stringify({
              turns: lightweightTurns,
              targetTurnIds: [targetIds[0]],
              host1Voice,
              host2Voice,
              existingSpeakerClips,
            }),
          }
        );
        setVoiceLockFakeFaultInjectorForTesting(null);
        assert.strictEqual(failQaRes.status, 200);
        assert.strictEqual(failQaRes.json.replacedCount, 0, "Failed identity QA must NOT replace clip");
        assert.strictEqual(failQaRes.json.keptOldCount, 1, "Failed identity QA must keep old clip");
        assert.strictEqual(failQaRes.json.results[0].keptOldClip, true);
        assert(
          typeof failQaRes.json.results[0].rejectReason === "string" &&
            failQaRes.json.results[0].rejectReason.length > 5,
          "Must return explicit rejectReason"
        );

        // Verify mixed-speaker selection is rejected BEFORE TTS (0 TTS calls)
        observations.length = 0;
        const mixedRes = await fetchJsonChecked(
          `${baseUrl}/api/podcast/voice-lock/regenerate-turns`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: authUserA,
            },
            body: JSON.stringify({
              turns: lightweightTurns,
              targetTurnIds: [femaleClips[0].id, maleClips[0].id],
              host1Voice,
              host2Voice,
            }),
          }
        );
        assert.strictEqual(mixedRes.status, 400, "Mixed speakers must be rejected with HTTP 400");
        assert.strictEqual(observations.length, 0, "Mixed speakers must perform 0 TTS calls");

        console.log(
          `✅ [8/10] Selective 3-turn regen: 1 TTS call (${VERONIKA_VOICE_LOCK_F1.id}), context=${regenRes.json.contextTurnIds.length} turns, 3 updated & 76 byte-for-byte identical, keep-old-on-QA-fail verified`
        );
        passed++;
      }
    }

    // =========================================================================
    // TEST 2: Synthetic 11-Minute Script (660s, 110 turns, 2 speakers)
    // =========================================================================
    {
      const synTurns = buildSynthetic11MinTurns();
      const startRes = await fetchJsonChecked(`${baseUrl}/api/podcast/voice-lock/start`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authUserA,
        },
        body: JSON.stringify({
          turns: synTurns,
          host1Voice: {
            voiceId: AZIZ_VOICE_LOCK_M2.id,
            voiceType: "prompted",
            identityVersion: AZIZ_VOICE_LOCK_M2.identityVersion,
            baseVoice: "Charon",
            gender: "male",
            name: "Азиз",
          },
          host2Voice: {
            voiceId: VERONIKA_VOICE_LOCK_F1.id,
            voiceType: "prompted",
            identityVersion: VERONIKA_VOICE_LOCK_F1.identityVersion,
            baseVoice: "Kore",
            gender: "female",
            name: "Вероника",
          },
          masterAudioMode: "time_aligned",
          totalVideoDurationSec: 660,
          bypassCache: true,
        }),
      });
      assert.strictEqual(startRes.status, 200, `11-min /start failed: ${JSON.stringify(startRes.json)}`);
      assert(startRes.elapsedMs < 2000, `11-min /start took ${startRes.elapsedMs}ms`);

      const finalStatus = await pollUntilSettled(baseUrl, startRes.json.jobId, authUserA);
      assert.strictEqual(finalStatus.status, "done");
      assert.strictEqual(finalStatus.ttsCallsUsed, 2, "11-min script must use exact 2 TTS calls");
      assert.strictEqual(finalStatus.totalTurns, 110);

      // Download with 7.5 MB default budget AND also verify pagination with a smaller 4 MB budget
      const dlDefault = await downloadAllClipsChecked(baseUrl, startRes.json.jobId, authUserA, 7_500_000);
      assert.strictEqual(dlDefault.turns.length, 110);
      assert(dlDefault.maxChunkBytes <= MAX_CLIPS_CHUNK_BYTES);

      const dlMulti = await downloadAllClipsChecked(baseUrl, startRes.json.jobId, authUserA, 4_000_000);
      assert.strictEqual(dlMulti.turns.length, 110);
      assert(dlMulti.chunksCount >= 2, `Expected multi-chunk pagination for 11-min clips, got ${dlMulti.chunksCount}`);
      assert(dlMulti.maxChunkBytes <= 4_000_000 + 8192);

      const stitched660 = stitchDialogueTurnsClient({
        turns: dlDefault.turns,
        masterAudioMode: "time_aligned",
        totalVideoDurationSec: 660,
      });
      assert(
        Math.abs(stitched660.totalDurationSeconds - 660) <= 0.05,
        `Expected 11-min stitched master === 660s, got ${stitched660.totalDurationSeconds}s`
      );
      console.log(
        `✅ [2/7] Synthetic 11-min (660s, 110 turns): TTS=2, chunks=${dlDefault.chunksCount} (max ${(dlDefault.maxChunkBytes / 1024 / 1024).toFixed(2)} MB <= 8 MB), multi-chunk test=${dlMulti.chunksCount} chunks, master=${stitched660.totalDurationSeconds}s`
      );
      passed++;
    }

    // =========================================================================
    // TEST 3: Import & Voice Lock Toggle Helpers
    // =========================================================================
    {
      const rawTiggo = fs.readFileSync(FIXTURE_PATH, "utf-8");
      const parsedTiggo = parseReadyScript(rawTiggo);
      const sp1 = parsedTiggo.speakers.find((s) => s.speakerId === "HOST_1")!;
      const sp2 = parsedTiggo.speakers.find((s) => s.speakerId === "HOST_2")!;

      // 3a: Import with Voice Lock OFF (assigns built-in), then toggle Voice Lock ON -> all turns get M2 & F1
      const importedOff = resolveVoicesForImportedScript({
        voiceLockMode: false,
        sp1Gender: sp1.gender,
        sp2Gender: sp2.gender,
        currentSpeaker1VoiceId: "",
        currentSpeaker2VoiceId: "",
        turns: parsedTiggo.turns,
        pickBuiltInVoice: (gender, exclude) => pickBuiltInVoiceForGender(PREBUILT_VOICE_PROFILES, gender, exclude),
      });
      assert(
        importedOff.turns.every((t) => t.voiceType === "prebuilt"),
        "Standard import should assign built-in voices"
      );

      const toggledOn = applyVoiceLockToggleToSpeakersAndTurns({
        enabled: true,
        speaker1Gender: sp1.gender,
        speaker2Gender: sp2.gender,
        speaker1VoiceId: importedOff.speaker1VoiceId || "",
        speaker2VoiceId: importedOff.speaker2VoiceId || "",
        turns: importedOff.turns,
      });
      assert.strictEqual(toggledOn.sameGenderErrorRu, undefined);
      const maleExpected = AZIZ_VOICE_LOCK_M2.id;
      const femaleExpected = VERONIKA_VOICE_LOCK_F1.id;
      for (const t of toggledOn.turns) {
        const expectedVoice = t.speakerGender === "female" ? femaleExpected : maleExpected;
        assert.strictEqual(t.voiceId, expectedVoice, `Turn ${t.id} voiceId mismatch after toggle`);
        assert.strictEqual(t.voiceType, "prompted", `Turn ${t.id} voiceType must be prompted after toggle`);
      }

      // 3b: Import while Voice Lock is ALREADY ON -> keeps M2 & F1 (never overwrites with built-in)
      const importedOn = resolveVoicesForImportedScript({
        voiceLockMode: true,
        sp1Gender: sp1.gender,
        sp2Gender: sp2.gender,
        currentSpeaker1VoiceId: sp1.gender === "male" ? maleExpected : femaleExpected,
        currentSpeaker2VoiceId: sp2.gender === "male" ? maleExpected : femaleExpected,
        turns: parsedTiggo.turns,
        pickBuiltInVoice: (gender, exclude) => pickBuiltInVoiceForGender(PREBUILT_VOICE_PROFILES, gender, exclude),
      });
      assert.strictEqual(importedOn.sameGenderErrorRu, undefined);
      for (const t of importedOn.turns) {
        const expectedVoice = t.speakerGender === "female" ? femaleExpected : maleExpected;
        assert.strictEqual(t.voiceId, expectedVoice, `Turn ${t.id} overwritten on import with Voice Lock ON`);
        assert.strictEqual(t.voiceType, "prompted");
      }
      console.log("✅ [3/7] Import + Voice Lock toggle: M2 & F1 applied/preserved on all 79 turns");
      passed++;
    }

    // =========================================================================
    // TEST 4: Two Same-Gender Speakers (2 Male & 2 Female) -> Error BEFORE TTS (0 TTS calls)
    // =========================================================================
    {
      const twoMaleTurns = [
        { id: "m1", speakerId: "HOST_1", speakerName: "Азиз", speakerGender: "male" as const, startSec: 0, endSec: 3, text: "Salom hammaga." },
        { id: "m2", speakerId: "HOST_2", speakerName: "Тимур", speakerGender: "male" as const, startSec: 4, endSec: 7, text: "Assalomu alaykum." },
      ];

      // Client toggle check: must NEVER assign same voice to both male speakers
      const toggleTwoMales = applyVoiceLockToggleToSpeakersAndTurns({
        enabled: true,
        speaker1Gender: "male",
        speaker2Gender: "male",
        speaker1VoiceId: "Charon",
        speaker2VoiceId: "Fenrir",
        turns: twoMaleTurns as any,
      });
      assert.notStrictEqual(
        toggleTwoMales.speaker1VoiceId,
        toggleTwoMales.speaker2VoiceId,
        "Must never assign identical voiceId to two male speakers"
      );
      assert.strictEqual(
        toggleTwoMales.sameGenderErrorRu,
        "Для двух мужских ведущих нужен второй постоянный голос"
      );

      // Client pre-flight check
      const clientCheck = validateVoiceLockSpeakerPair([
        { speakerId: "HOST_1", gender: "male", voiceId: AZIZ_VOICE_LOCK_M2.id },
        { speakerId: "HOST_2", gender: "male", voiceId: AZIZ_VOICE_LOCK_M2.id },
      ]);
      assert.strictEqual(clientCheck.ok, false);
      if (!clientCheck.ok) {
        assert.strictEqual(clientCheck.errorRu, "Для двух мужских ведущих нужен второй постоянный голос");
      }

      // Server POST /start check: 2 male speakers with same voice -> HTTP 400 & 0 TTS calls
      observations.length = 0;
      const maleServerRes = await fetchJsonChecked(`${baseUrl}/api/podcast/voice-lock/start`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authUserA,
        },
        body: JSON.stringify({
          turns: twoMaleTurns,
          host1Voice: { voiceId: AZIZ_VOICE_LOCK_M2.id, voiceType: "prompted", gender: "male", name: "Азиз" },
          host2Voice: { voiceId: AZIZ_VOICE_LOCK_M2.id, voiceType: "prompted", gender: "male", name: "Тимур" },
          masterAudioMode: "time_aligned",
          totalVideoDurationSec: 10,
        }),
      });
      assert.strictEqual(maleServerRes.status, 400);
      assert(
        String(maleServerRes.json.error || "").includes("Для двух мужских ведущих нужен второй постоянный голос"),
        `Unexpected 2-male error: ${JSON.stringify(maleServerRes.json)}`
      );
      assert.strictEqual(observations.length, 0, "Expected 0 TTS calls for 2 male speakers");

      // Server POST /start check: 2 female speakers -> HTTP 400 & 0 TTS calls
      const twoFemaleTurns = [
        { id: "f1", speakerId: "HOST_1", speakerName: "Вероника", speakerGender: "female" as const, startSec: 0, endSec: 3, text: "Salom do'stlar." },
        { id: "f2", speakerId: "HOST_2", speakerName: "Малика", speakerGender: "female" as const, startSec: 4, endSec: 7, text: "Xush kelibsiz." },
      ];
      const femaleServerRes = await fetchJsonChecked(`${baseUrl}/api/podcast/voice-lock/start`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authUserA,
        },
        body: JSON.stringify({
          turns: twoFemaleTurns,
          host1Voice: { voiceId: VERONIKA_VOICE_LOCK_F1.id, voiceType: "prompted", gender: "female", name: "Вероника" },
          host2Voice: { voiceId: VERONIKA_VOICE_LOCK_F1.id, voiceType: "prompted", gender: "female", name: "Малика" },
          masterAudioMode: "time_aligned",
          totalVideoDurationSec: 10,
        }),
      });
      assert.strictEqual(femaleServerRes.status, 400);
      assert(
        String(femaleServerRes.json.error || "").includes("Для двух женских ведущих нужен второй постоянный голос"),
        `Unexpected 2-female error: ${JSON.stringify(femaleServerRes.json)}`
      );
      assert.strictEqual(observations.length, 0, "Expected 0 TTS calls for 2 female speakers");
      console.log("✅ [4/7] Same-gender guard (2 male & 2 female): rejected BEFORE TTS (0 TTS calls)");
      passed++;
    }

    // =========================================================================
    // TEST 5: Ready WAV Validation (24 kHz mono 16-bit PCM, 0 TTS calls, > 0.5s warning with both durations)
    // =========================================================================
    {
      observations.length = 0;

      // Valid 24 kHz mono 16-bit WAV matching video duration (within 0.5s) -> OK, no warning
      const validWavBytes = buildCustomWavHeader({
        sampleRate: 24000,
        numChannels: 1,
        bitsPerSample: 16,
        durationSec: 522.8,
      });
      const okClose = validateReadyMasterWav(validWavBytes, 523.0);
      assert.strictEqual(okClose.ok, true, `Valid WAV rejected: ${okClose.errorRu}`);
      assert.strictEqual(okClose.durationMismatchWarning, undefined, "Diff 0.2s should NOT warn");

      // Valid WAV with > 0.5s mismatch -> OK + warning showing BOTH durations
      const mismatchWavBytes = buildCustomWavHeader({
        sampleRate: 24000,
        numChannels: 1,
        bitsPerSample: 16,
        durationSec: 512.0,
      });
      const okWarn = validateReadyMasterWav(mismatchWavBytes, 523.0);
      assert.strictEqual(okWarn.ok, true);
      assert(
        typeof okWarn.durationMismatchWarning === "string" &&
          okWarn.durationMismatchWarning.includes("512.00") &&
          okWarn.durationMismatchWarning.includes("523.00"),
        `Warning must include both durations (512.00 and 523.00), got: ${okWarn.durationMismatchWarning}`
      );

      // Invalid sample rate (44.1 kHz) -> rejected
      const badRate = validateReadyMasterWav(
        buildCustomWavHeader({ sampleRate: 44100, numChannels: 1, bitsPerSample: 16, durationSec: 2 }),
        2
      );
      assert.strictEqual(badRate.ok, false, "44.1 kHz WAV must be rejected");

      // Invalid channel count (stereo) -> rejected
      const badStereo = validateReadyMasterWav(
        buildCustomWavHeader({ sampleRate: 24000, numChannels: 2, bitsPerSample: 16, durationSec: 2 }),
        2
      );
      assert.strictEqual(badStereo.ok, false, "Stereo WAV must be rejected");

      assert.strictEqual(observations.length, 0, "Ready WAV check must perform 0 TTS calls");
      console.log(
        `✅ [5/7] Ready WAV validation: 24kHz mono 16-bit accepted (0 TTS), bad formats rejected, mismatch warning="${okWarn.durationMismatchWarning}"`
      );
      passed++;
    }

    // =========================================================================
    // TEST 6: One Track Crashes/Fails in Promise.all -> Second Track Preserved & Downloadable
    // =========================================================================
    {
      const partialTurns = [
        { id: "p1", speakerId: "HOST_1", speakerName: "Азиз", speakerGender: "male", startSec: 0, endSec: 4, text: "Salom, bugun yangi krossoverni sinab ko'ramiz." },
        { id: "p2", speakerId: "HOST_2", speakerName: "Вероника", speakerGender: "female", startSec: 5, endSec: 9, text: "Ha, bu mashina juda qiziqarli ko'rinadi." },
        { id: "p3", speakerId: "HOST_1", speakerName: "Азиз", speakerGender: "male", startSec: 10, endSec: 14, text: "Keling, avval uning saloni va qulayliklariga qaraymiz." },
        { id: "p4", speakerId: "HOST_2", speakerName: "Вероника", speakerGender: "female", startSec: 15, endSec: 19, text: "Uchinchi qator ham keng ekan." },
      ];

      setVoiceLockFakeFaultInjectorForTesting(({ speaker }) => {
        if (speaker.speakerId === "HOST_2") {
          return { throwError: "Simulated Gemini 503 crash on HOST_2" };
        }
        return null;
      });

      const startRes = await fetchJsonChecked(`${baseUrl}/api/podcast/voice-lock/start`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authUserA,
        },
        body: JSON.stringify({
          turns: partialTurns,
          host1Voice: {
            voiceId: AZIZ_VOICE_LOCK_M2.id,
            voiceType: "prompted",
            identityVersion: AZIZ_VOICE_LOCK_M2.identityVersion,
            baseVoice: "Charon",
            gender: "male",
            name: "Азиз",
          },
          host2Voice: {
            voiceId: VERONIKA_VOICE_LOCK_F1.id,
            voiceType: "prompted",
            identityVersion: VERONIKA_VOICE_LOCK_F1.identityVersion,
            baseVoice: "Kore",
            gender: "female",
            name: "Вероника",
          },
          masterAudioMode: "time_aligned",
          totalVideoDurationSec: 22,
          bypassCache: true,
        }),
      });
      assert.strictEqual(startRes.status, 200);

      const finalStatus = await pollUntilSettled(baseUrl, startRes.json.jobId, authUserA);
      setVoiceLockFakeFaultInjectorForTesting(null);

      assert.strictEqual(finalStatus.status, "done", "Job must finish as done when 1 of 2 tracks succeeds");
      assert.strictEqual(finalStatus.partialSuccess, true, "partialSuccess must be true");
      assert.strictEqual(finalStatus.overallSuccess, false, "overallSuccess must be false");

      const host1Track = finalStatus.speakerTracks.find((t: any) => t.speakerId === "HOST_1");
      const host2Track = finalStatus.speakerTracks.find((t: any) => t.speakerId === "HOST_2");
      assert.strictEqual(host1Track?.status, "ok", "HOST_1 must succeed when HOST_2 crashes");
      assert.strictEqual(host2Track?.status, "failed", "HOST_2 must be marked failed");
      assert(
        String(host2Track?.error || "").includes("Simulated Gemini 503 crash on HOST_2"),
        `HOST_2 error text must be preserved: ${host2Track?.error}`
      );

      const { turns: downloaded } = await downloadAllClipsChecked(baseUrl, startRes.json.jobId, authUserA);
      const host1Clips = downloaded.filter((t) => t.speakerId === "HOST_1");
      const host2Clips = downloaded.filter((t) => t.speakerId === "HOST_2");
      assert.strictEqual(host1Clips.length, 2);
      assert(
        host1Clips.every((t) => typeof t.audioBase64 === "string" && t.audioBase64.length > 100 && t.qa === "ok"),
        "All surviving HOST_1 clips must be intact & downloadable"
      );
      assert(
        host2Clips.every((t) => t.synthesisFailed === true && t.qa === "failed"),
        "Crashed HOST_2 turns must be marked failed"
      );

      // Verify surviving clips still stitch cleanly
      const stitchedPartial = stitchDialogueTurnsClient({
        turns: downloaded,
        masterAudioMode: "time_aligned",
        totalVideoDurationSec: 22,
      });
      assert(Math.abs(stitchedPartial.totalDurationSeconds - 22) <= 0.1);
      console.log(
        "✅ [6/10] Parallel Promise.all crash isolation: HOST_2 crashed, HOST_1 preserved & downloadable"
      );
      passed++;
    }

    // =========================================================================
    // TEST 9 (Parts 4 & 5 on REAL saved Tiggo 8 WAVs & report-fixed.md):
    // - Contiguous 20-30s track windows with ZERO gaps
    // - Per-turn acoustic outlier check flags AT LEAST R051 with «🎧 послушать» (warning, NOT qa='failed')
    // - Short-turn check flags R018, R034, R037, R039, R042, R044, R047, R049, R053
    // - suggestLongerTurnOptionsViaLlm returns 2 options in fake mode (0 live API calls)
    // =========================================================================
    {
      const stage2Dir = path.resolve(process.cwd(), "public", "audio", "voice-lock-stage2");
      const reportMd = fs.readFileSync(path.join(stage2Dir, "report-fixed.md"), "utf8");
      const verPcm = extractRawPcm24k(fs.readFileSync(path.join(stage2Dir, "tiggo8-veronika-F1-raw.wav")));
      const azizPcm = extractRawPcm24k(fs.readFileSync(path.join(stage2Dir, "tiggo8-aziz-M2-raw.wav")));

      // Verify contiguous 20-30s windows with ZERO gaps across full tracks
      for (const [name, pcm] of [
        ["Вероника", verPcm],
        ["Азиз", azizPcm],
      ] as const) {
        const dur = pcm.length / (PCM_SAMPLE_RATE * 2);
        const wins = buildContiguousTrackWindows(dur);
        assert(wins.length >= 7, `${name}: expected >=7 windows for ${dur.toFixed(1)}s`);
        assert.strictEqual(wins[0].startSec, 0, `${name}: first window must start at 0`);
        assert(
          Math.abs(wins[wins.length - 1].endSec - dur) <= 0.05,
          `${name}: last window must reach end of track`
        );
        for (let i = 0; i < wins.length; i++) {
          const wLen = wins[i].endSec - wins[i].startSec;
          assert(wLen >= 20 && wLen <= 30, `${name} win_${i} duration ${wLen}s out of [20, 30]s`);
          if (i > 0) {
            assert(
              Math.abs(wins[i].startSec - wins[i - 1].endSec) <= 0.02,
              `${name}: gap detected between win_${i - 1} and win_${i}`
            );
          }
        }
      }

      const verClips: Array<{ turnId: string; rawPcm: Buffer; lufsBefore: number | null }> = [];
      const azizClips: Array<{ turnId: string; rawPcm: Buffer; lufsBefore: number | null }> = [];
      const shortFlaggedIds = new Set<string>();

      for (const line of reportMd.split("\n")) {
        if (!line.startsWith("|")) continue;
        const cols = line.split("|").map((c) => c.trim());
        if (cols.length < 13 || !/^\d+$/.test(cols[1])) continue;
        const idx = parseInt(cols[1], 10);
        const turnId = `R${String(idx).padStart(3, "0")}`;
        const tcMatch = cols[2].match(/([\d.]+)[–-]([\d.]+)/);
        const sp = cols[3];
        const rawMatch = cols[5].match(/([\d.]+)[–-]([\d.]+)/);
        const clipDur = parseFloat(cols[6].split("/")[0]);
        const shiftSec = parseFloat(cols[8].replace("+", "")) || 0;
        const lufsMatch = cols[12].match(/(-?[\d.]+)\s*→/);
        if (!tcMatch || !rawMatch) continue;
        const startSec = parseFloat(tcMatch[1]);
        const endSec = parseFloat(tcMatch[2]);
        const rawS = parseFloat(rawMatch[1]);
        const rawE = parseFloat(rawMatch[2]);
        const lufsBefore = lufsMatch ? parseFloat(lufsMatch[1]) : null;
        const srcPcm = sp.includes("Вероника") ? verPcm : azizPcm;
        const b0 = Math.max(0, Math.floor(rawS * PCM_SAMPLE_RATE) * 2);
        const b1 = Math.min(srcPcm.length, Math.floor(rawE * PCM_SAMPLE_RATE) * 2);
        const clipPcm = trimSilenceEdgesPcm(Buffer.from(srcPcm.subarray(b0, b1)));
        if (sp.includes("Вероника")) {
          verClips.push({ turnId, rawPcm: clipPcm, lufsBefore });
        } else {
          azizClips.push({ turnId, rawPcm: clipPcm, lufsBefore });
        }

        const shortInfo = computeShortTurnInfo({
          startSec,
          endSec,
          dubbedDurationSec: clipDur,
          shiftedStartBySec: shiftSec,
          text: "Qisqa matn sinovi",
        });
        if (shortInfo?.isShortTurn) shortFlaggedIds.add(turnId);
      }

      const verOutliers = analyzeSpeakerTurnAcousticsAndOutliers({
        clips: verClips,
        gender: "female",
      });
      const r051 = verOutliers.perTurn.find((t) => t.turnId === "R051");
      assert(r051, "R051 must be present in Veronika clips");
      assert.strictEqual(
        r051.listenFlag,
        true,
        `R051 MUST receive «🎧 послушать» flag! Got: ${JSON.stringify(r051)}`
      );
      assert(
        r051.metrics.outlierCriteriaCount >= 2,
        `R051 expected >= 2 outlier criteria, got ${r051.metrics.outlierCriteriaCount}`
      );

      const expectedShortTurns = ["R018", "R034", "R037", "R039", "R042", "R044", "R047", "R049", "R053"];
      for (const reqId of expectedShortTurns) {
        assert(
          shortFlaggedIds.has(reqId),
          `Short-turn detector MUST flag ${reqId} (flagged: ${Array.from(shortFlaggedIds).join(", ")})`
        );
      }

      // Verify suggestLongerTurnOptionsViaLlm returns 2 distinct options (fake mode, 0 live calls)
      const longer = await suggestLongerTurnOptionsViaLlm({} as any, {
        originalTextRu: "Очень удобно в дороге.",
        currentUzbekText: "Yo'lda juda qulay.",
        endedEarlierBySec: 2.4,
        dubbedDurationSec: 3.6,
      });
      assert.strictEqual(longer.options.length, 2);
      assert.notStrictEqual(longer.options[0], longer.options[1]);

      console.log(
        `✅ [9/10] Real Tiggo 8 WAV audit: R051 flagged «🎧 послушать» (${r051.listenReasons.join("; ")}), all 9 short turns flagged (${expectedShortTurns.join(", ")}), 2 longer options generated`
      );
      passed++;
    }

    // =========================================================================
    // TEST 10 (Part 6): MP4 Mux Loudness Pipeline on Synthetic -7 dBFS Original + -18 LUFS Uzbek Voice
    // - Non-speech original leveled to -22 ± 1 LUFS
    // - Under-speech original ducked smoothly (200ms) by -15 dB (~-37 LUFS)
    // - Final MP4 measured -14 ± 0.5 LUFS, True Peak <= -1.5 dBTP
    // - 0% mute_speech_keep_music mode also verified
    // =========================================================================
    {
      const ffmpegBin = resolveFfmpegPath();
      assert(ffmpegBin, "ffmpeg binary must be available for MP4 mux loudness test");

      const muxWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "ovozstudio-mux-test-"));
      let outSmartPath = "";
      let outMutePath = "";
      try {
        const videoDurationSec = 14;
        const synthVideoPath = path.join(muxWorkDir, "orig_loud_music.mp4");

        // Create a 14s synthetic MP4 with a loud -7 dBFS RMS complex chord audio track (48 kHz stereo)
        const sr48 = 48000;
        const totalFrames48 = sr48 * videoDurationSec;
        const origPcm48 = Buffer.alloc(totalFrames48 * 4);
        // Target ~-7 dBFS RMS (~0.447 RMS -> sum of 3 sines normalized so RMS ≈ 0.447)
        for (let f = 0; f < totalFrames48; f++) {
          const t = f / sr48;
          const wave =
            0.35 * Math.sin(2 * Math.PI * 330 * t) +
            0.30 * Math.sin(2 * Math.PI * 440 * t) +
            0.24 * Math.sin(2 * Math.PI * 660 * t);
          const s = Math.max(-32767, Math.min(32767, Math.round(wave * 32767)));
          origPcm48.writeInt16LE(s, f * 4);
          origPcm48.writeInt16LE(s, f * 4 + 2);
        }
        const origWavPath = path.join(muxWorkDir, "orig_loud_music.wav");
        const hdr48 = Buffer.alloc(44);
        hdr48.write("RIFF", 0);
        hdr48.writeUInt32LE(36 + origPcm48.length, 4);
        hdr48.write("WAVE", 8);
        hdr48.write("fmt ", 12);
        hdr48.writeUInt32LE(16, 16);
        hdr48.writeUInt16LE(1, 20);
        hdr48.writeUInt16LE(2, 22);
        hdr48.writeUInt32LE(sr48, 24);
        hdr48.writeUInt32LE(sr48 * 4, 28);
        hdr48.writeUInt16LE(4, 32);
        hdr48.writeUInt16LE(16, 34);
        hdr48.write("data", 36);
        hdr48.writeUInt32LE(origPcm48.length, 40);
        fs.writeFileSync(origWavPath, Buffer.concat([hdr48, origPcm48]));

        execFileSync(
          ffmpegBin,
          [
            "-y",
            "-f",
            "lavfi",
            "-i",
            `color=c=black:s=320x240:r=24:d=${videoDurationSec}`,
            "-i",
            origWavPath,
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-shortest",
            synthVideoPath,
          ],
          { stdio: "ignore" }
        );

        // Create a 14s synthetic 24 kHz mono Uzbek dubbing WAV at ~-18 LUFS during speech intervals
        const spokenIntervals = [
          { startSec: 2.5, endSec: 6.5 },
          { startSec: 8.5, endSec: 11.5 },
        ];
        const totalSamples24 = PCM_SAMPLE_RATE * videoDurationSec;
        const dubPcm24 = Buffer.alloc(totalSamples24 * 2, 0);
        // Speech-like harmonic signal calibrated to ~-18.0 LUFS integrated during speech
        for (const iv of spokenIntervals) {
          const s0 = Math.floor(iv.startSec * PCM_SAMPLE_RATE);
          const s1 = Math.floor(iv.endSec * PCM_SAMPLE_RATE);
          for (let i = s0; i < s1; i++) {
            const t = i / PCM_SAMPLE_RATE;
            const syllEnv = 0.75 + 0.25 * Math.sin(2 * Math.PI * 4.5 * t);
            const sig =
              syllEnv *
              (0.19 * Math.sin(2 * Math.PI * 195 * t) +
                0.14 * Math.sin(2 * Math.PI * 390 * t) +
                0.085 * Math.sin(2 * Math.PI * 780 * t) +
                0.068 * Math.sin(2 * Math.PI * 1560 * t));
            dubPcm24.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(sig * 32767))), i * 2);
          }
        }
        const dubWavBuf = buildWav24k(dubPcm24);

        // 10a: smart_ducking (-22 LUFS non-speech, -15 dB under speech, 200ms ramps, 2-pass loudnorm -14 LUFS / <= -1.5 dBTP)
        const smartMux = await muxDubbedAudioWithVideoFile({
          videoFilePath: synthVideoPath,
          dubbedWavBuffer: dubWavBuf,
          spokenIntervals,
          backgroundMode: "smart_ducking",
        });
        outSmartPath = smartMux.outMp4Path;
        const lr = smartMux.loudnessReport;

        assert(fs.existsSync(outSmartPath) && fs.statSync(outSmartPath).size > 1000, "Output MP4 must exist");
        assert.strictEqual(lr.duckTransitionMs, 200, "Ducking transition must be 200ms (150-250ms)");
        assert(
          typeof lr.origNoSpeechLufs === "number" &&
            Math.abs(lr.origNoSpeechLufs - -22.0) <= 1.0,
          `Non-speech original MUST be -22 ± 1 LUFS, got ${lr.origNoSpeechLufs}`
        );
        assert(
          typeof lr.origUnderSpeechLufs === "number" &&
            lr.origUnderSpeechLufs <= lr.origNoSpeechLufs - 13.0,
          `Under-speech original must be ~-15 dB quieter than non-speech (${lr.origNoSpeechLufs}), got ${lr.origUnderSpeechLufs}`
        );
        assert(
          typeof lr.finalLufs === "number" && Math.abs(lr.finalLufs - -14.0) <= 0.5,
          `Final MP4 MUST be -14 ± 0.5 LUFS, got ${lr.finalLufs}`
        );
        assert(
          typeof lr.finalTruePeakDbtp === "number" && lr.finalTruePeakDbtp <= -1.5,
          `Final MP4 True Peak MUST be <= -1.5 dBTP, got ${lr.finalTruePeakDbtp}`
        );

        // 10b: mute_speech_keep_music (0% under speech, -22 LUFS non-speech, -14 LUFS final)
        const muteMux = await muxDubbedAudioWithVideoFile({
          videoFilePath: synthVideoPath,
          dubbedWavBuffer: dubWavBuf,
          spokenIntervals,
          backgroundMode: "mute_speech_keep_music",
        });
        outMutePath = muteMux.outMp4Path;
        const lrMute = muteMux.loudnessReport;
        assert(
          typeof lrMute.origNoSpeechLufs === "number" &&
            Math.abs(lrMute.origNoSpeechLufs - -22.0) <= 1.0,
          `mute_speech_keep_music non-speech must be -22 ± 1 LUFS, got ${lrMute.origNoSpeechLufs}`
        );
        assert.strictEqual(lrMute.origUnderSpeechLufs, null, "mute_speech_keep_music under-speech must be 0% (null)");
        assert(
          typeof lrMute.finalLufs === "number" && Math.abs(lrMute.finalLufs - -14.0) <= 0.5,
          `mute_speech_keep_music final MP4 must be -14 ± 0.5 LUFS, got ${lrMute.finalLufs}`
        );
        assert(
          typeof lrMute.finalTruePeakDbtp === "number" && lrMute.finalTruePeakDbtp <= -1.5,
          `mute_speech_keep_music final TP must be <= -1.5 dBTP, got ${lrMute.finalTruePeakDbtp}`
        );

        console.log(
          `✅ [10/12] MP4 Mux Loudness Pipeline (smart_ducking): voice=${lr.voiceLufs} LUFS, origRawNoSpeech=${lr.origRawNoSpeechLufs} LUFS -> origNoSpeech=${lr.origNoSpeechLufs} LUFS, origUnderSpeech=${lr.origUnderSpeechLufs} LUFS, final=${lr.finalLufs} LUFS, TruePeak=${lr.finalTruePeakDbtp} dBTP, ramp=${lr.duckTransitionMs}ms`
        );
        console.log(
          `   ↳ mute_speech_keep_music: origNoSpeech=${lrMute.origNoSpeechLufs} LUFS, origUnderSpeech=0%, final=${lrMute.finalLufs} LUFS, TruePeak=${lrMute.finalTruePeakDbtp} dBTP`
        );
        passed++;
      } finally {
        if (outSmartPath) fs.rmSync(outSmartPath, { force: true });
        if (outMutePath) fs.rmSync(outMutePath, { force: true });
        fs.rmSync(muxWorkDir, { recursive: true, force: true });
      }
    }

    // =========================================================================
    // TEST 11 (Part 2 & 4): Voice Lock Truncation QA + Fast Complete Warning +
    // Long Emotional Warning + RMS >=150ms End-Extension + Lost-Audio Report
    // =========================================================================
    {
      const qaTurns = [
        {
          id: "R001",
          speakerId: "HOST_1",
          speakerName: "Азиз",
          gender: "male" as const,
          text: "Assalomu alaykum aziz do'stlar, bugun yangi krossoverni sinovdan o'tkazamiz.",
          intonationRu: "Дружелюбно",
          startSec: 0,
          endSec: 5.0,
          gapAfterSec: 1.0,
          nextTurnStartSec: 6.0,
        },
        {
          id: "R002",
          speakerId: "HOST_2",
          speakerName: "Вероника",
          gender: "female" as const,
          text: "Zaryadlash esimdan chiqib, yonimda rozetka bo'lmasa-chi?",
          intonationRu: "С лёгким волнением",
          startSec: 6.0,
          endSec: 10.5,
          gapAfterSec: 1.0,
          nextTurnStartSec: 11.5,
        },
        {
          id: "R003",
          speakerId: "HOST_2",
          speakerName: "Вероника",
          gender: "female" as const,
          text: "Shahar ichida elektr rejimida juda jim va yumshoq yuradi, to'g'rimi?",
          intonationRu: "Бодро",
          startSec: 11.5,
          endSec: 16.5,
          gapAfterSec: 1.0,
          nextTurnStartSec: 17.5,
        },
        {
          id: "R004",
          speakerId: "HOST_2",
          speakerName: "Вероника",
          gender: "female" as const,
          text: "Ha, albatta, judayam qulay ekan! <laugh>",
          intonationRu: "Смеясь, с улыбкой",
          startSec: 17.5,
          endSec: 21.5,
          gapAfterSec: 2.5,
          nextTurnStartSec: 24.0,
        },
        {
          id: "R005",
          speakerId: "HOST_1",
          speakerName: "Азиз",
          gender: "male" as const,
          text: "Endi esa magistral yo'lda tezlanishni tekshirib ko'ramiz.",
          intonationRu: "Уверенно",
          startSec: 24.0,
          endSec: 28.5,
          gapAfterSec: 1.5,
          nextTurnStartSec: 30.0,
        },
      ];

      // Speaker HOST_2 turns order:
      //   idx 0 = R002 -> TRUNCATED last 40% (ratio ~0.60, fits timeline, full-track spokenText full -> MUST fail «вероятно обрезано» ONLY on R002!)
      //   idx 1 = R003 -> FAST but COMPLETE (ratio 0.55 / >7.5 syl/s, full words heard -> MUST be qa="ok" + warning «быстрая речь»)
      //   idx 2 = R004 -> LONG EMOTIONAL in available window (duration 4.6s > 1.6x expected, fits 4s+2.5s=6.5s window -> MUST stay qa="ok" + warning)
      setVoiceLockFakeFaultInjectorForTesting(({ speaker }) => {
        if (speaker.speakerId === "HOST_2") {
          return {
            truncateLastFractionByTurnIndex: { 0: 0.4 },
            fastCompleteTurnByIndex: { 1: 0.55 },
            overrideTurnDurationSecByIndex: { 2: 4.6 },
          };
        }
        return null;
      });

      const host1Voice = {
        voiceId: AZIZ_VOICE_LOCK_M2.id,
        voiceType: "prompted" as const,
        identityVersion: AZIZ_VOICE_LOCK_M2.identityVersion,
        baseVoice: "Charon",
        gender: "male" as const,
        name: "Азиз",
      };
      const host2Voice = {
        voiceId: VERONIKA_VOICE_LOCK_F1.id,
        voiceType: "prompted" as const,
        identityVersion: VERONIKA_VOICE_LOCK_F1.identityVersion,
        baseVoice: "Kore",
        gender: "female" as const,
        name: "Вероника",
      };

      const startQaRes = await fetchJsonChecked(`${baseUrl}/api/podcast/voice-lock/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authUserA },
        body: JSON.stringify({
          turns: qaTurns,
          host1Voice,
          host2Voice,
          masterAudioMode: "time_aligned",
          totalVideoDurationSec: 32,
          bypassCache: true,
        }),
      });
      assert.strictEqual(startQaRes.status, 200);
      const statusQa = await pollUntilSettled(baseUrl, startQaRes.json.jobId, authUserA);
      setVoiceLockFakeFaultInjectorForTesting(null);

      const host2Track = (statusQa.speakerTracks || []).find((t: any) => t.speakerId === "HOST_2");
      const host1Track = (statusQa.speakerTracks || []).find((t: any) => t.speakerId === "HOST_1");
      assert(host2Track && host1Track, "Expected both speaker tracks in status");
      assert.strictEqual(host1Track.status, "ok", "HOST_1 should pass cleanly");
      assert.strictEqual(host2Track.status, "failed", "HOST_2 track should be failed due to truncated R002");

      const host2Warnings: string[] = host2Track.warnings || [];
      assert(
        host2Warnings.some((w) => w.includes("быстрая речь")),
        `Expected «быстрая речь» warning for fast-complete R003, got: ${JSON.stringify(host2Warnings)}`
      );
      assert(
        host2Warnings.some((w) => w.includes("clip_duration_ratio_warning") || w.includes("clip_duration_vocal_burst_warning")),
        `Expected long emotional duration warning for R004, got: ${JSON.stringify(host2Warnings)}`
      );

      const { turns: qaClips } = await downloadAllClipsChecked(baseUrl, startQaRes.json.jobId, authUserA);
      const r002 = qaClips.find((c) => c.id === "R002");
      const r003 = qaClips.find((c) => c.id === "R003");
      const r004 = qaClips.find((c) => c.id === "R004");
      const r001 = qaClips.find((c) => c.id === "R001");
      assert(r002 && r003 && r004 && r001);

      assert.strictEqual(r002.qa, "failed", "Truncated R002 (-40%) MUST be qa='failed'");
      assert(
        String(r002.qaReason || "").toLowerCase().includes("вероятно обрезано"),
        `R002 qaReason must contain «вероятно обрезано», got: ${r002.qaReason}`
      );
      assert.strictEqual(r003.qa, "ok", `Fast-complete R003 MUST stay qa='ok' (warning only), got qaReason=${r003.qaReason}`);
      assert.strictEqual(r004.qa, "ok", `Long emotional R004 in window MUST stay qa='ok' (warning only), got qaReason=${r004.qaReason}`);
      assert.strictEqual(r001.qa, "ok", "Normal R001 must be qa='ok'");

      // 11b: Verify RMS end-extension (>=150ms silence) rescues an early alignment cut & lost-audio detector catches gap audio
      const part1 = generateSyntheticTurnPcm(1.2, 240);
      const shortCommaGap = Buffer.alloc(Math.round(0.06 * PCM_BYTES_PER_SEC), 0); // 60ms internal comma (< 150ms!)
      const part2Tail = generateSyntheticTurnPcm(0.8, 240); // rest of R027 after comma
      const realPause1 = Buffer.alloc(Math.round(0.35 * PCM_BYTES_PER_SEC), 0); // 350ms silence (>= 150ms)
      const orphanIsland = generateSyntheticTurnPcm(0.6, 240); // orphaned sound between R027 and R029
      const realPause2 = Buffer.alloc(Math.round(0.35 * PCM_BYTES_PER_SEC), 0);
      const nextTurnAudio = generateSyntheticTurnPcm(1.5, 240); // R029
      const rawConcat = Buffer.concat([
        part1,
        shortCommaGap,
        part2Tail,
        realPause1,
        orphanIsland,
        realPause2,
        nextTurnAudio,
      ]);

      // Alignment wrongly cut R027 at 1.20s (at the 60ms comma) and started R029 at 3.36s
      const segMap = new Map<number, any>([
        [0, { startSec: 0, endSec: 1.2, found: true, voice: "female", spokenText: "Zaryadlash esimdan chiqib yonimda rozetka bo'lmasa-chi" }],
        [1, { startSec: 3.36, endSec: 4.86, found: true, voice: "female", spokenText: "Keyingi gapimiz mana shunday bo'ladi" }],
      ]);
      const extSliced = slicePcmByAlignmentSegments(
        rawConcat,
        [
          { index: 0, speaker: "Вероника", text: "Zaryadlash esimdan chiqib, yonimda rozetka bo'lmasa-chi?", gender: "female" },
          { index: 1, speaker: "Вероника", text: "Keyingi gapimiz mana shunday bo'ladi.", gender: "female" },
        ],
        segMap,
        { extendEndToSilenceMs: 150, turnIds: ["R027", "R029"] }
      );
      const rescuedClip0 = extSliced.clips[0];
      assert(rescuedClip0, "R027 clip should be sliced");
      assert(
        rescuedClip0.durationSec >= 1.9,
        `RMS >=150ms end-extension should rescue the 0.8s tail after 60ms comma (>=1.9s), got ${rescuedClip0.durationSec}s`
      );
      assert(
        extSliced.lostAudioGaps.length === 1 &&
          extSliced.lostAudioGaps[0].messageRu.includes("потерянный звук") &&
          extSliced.lostAudioGaps[0].messageRu.includes("R027") &&
          extSliced.lostAudioGaps[0].messageRu.includes("R029"),
        `Expected lost-audio report between R027 and R029, got ${JSON.stringify(extSliced.lostAudioGaps)}`
      );

      console.log(
        `✅ [11/12] Truncation QA & Slicer: R002(-40%)=failed «вероятно обрезано», R003(fast complete)=ok+«быстрая речь», R004(long emotional)=ok+warning, RMS-ext rescued ${rescuedClip0.durationSec}s, lostAudio="${extSliced.lostAudioGaps[0].messageRu}"`
      );
      passed++;
    }

    // =========================================================================
    // TEST 12 (Part 3 & 4): Browser Master Length == Loaded Video Metadata (523s)
    // in BOTH Orders: Video->Import AND Import->Video (plus Post-Synthesis Video Load)
    // =========================================================================
    {
      const tiggoScript = parseReadyScript(fs.readFileSync(FIXTURE_PATH, "utf-8"));
      assert(
        tiggoScript.totalDurationSec < 520,
        `Expected Tiggo 8 script end < 520s (approx 512s), got ${tiggoScript.totalDurationSec}`
      );
      const realVideoMetaSec = 523.0;

      // Build lightweight fake-audio turns from the parsed 79-turn script
      const sampleToneWavB64 = buildWav24k(generateSyntheticTurnPcm(1.0, 220)).toString("base64");
      const mockSynthTurns = tiggoScript.turns.map((t) => ({
        ...t,
        audioBase64: sampleToneWavB64,
        durationSeconds: 1.0,
        dubbedDurationSec: 1.0,
      }));

      // Order A: Upload 523s video FIRST -> Import 512s script SECOND
      const stA0 = { uploadedVideoDurationSec: 0, totalVideoDurationSec: 0 };
      const stA1 = applyVideoMetadataDuration(stA0, realVideoMetaSec);
      assert.strictEqual(stA1.uploadedVideoDurationSec, 523);
      assert.strictEqual(stA1.totalVideoDurationSec, 523);
      const stA2 = applyScriptImportDuration(stA1, tiggoScript.totalDurationSec);
      assert.strictEqual(stA2.uploadedVideoDurationSec, 523, "Import after video must NOT overwrite 523s");
      assert.strictEqual(stA2.totalVideoDurationSec, 523);
      const resolvedA = resolveMasterVideoDurationSec({
        uploadedVideoDurationSec: stA2.uploadedVideoDurationSec,
        totalVideoDurationSec: stA2.totalVideoDurationSec,
        turns: mockSynthTurns,
        noSpeechIntervals: tiggoScript.noSpeechIntervals,
      });
      assert.strictEqual(resolvedA, 523);
      const stitchedA = stitchDialogueTurnsClient({
        turns: mockSynthTurns,
        masterAudioMode: "time_aligned",
        totalVideoDurationSec: resolvedA,
      });
      assert(
        Math.abs(stitchedA.totalDurationSeconds - 523) <= 0.1,
        `Order A (Video->Import) master MUST be 523s, got ${stitchedA.totalDurationSeconds}s`
      );

      // Order B: Import 512s script FIRST -> Upload 523s video SECOND
      const stB0 = { uploadedVideoDurationSec: 0, totalVideoDurationSec: 0 };
      const stB1 = applyScriptImportDuration(stB0, tiggoScript.totalDurationSec);
      assert.strictEqual(stB1.uploadedVideoDurationSec, 0);
      assert.strictEqual(stB1.totalVideoDurationSec, tiggoScript.totalDurationSec);
      const stB2 = applyVideoMetadataDuration(stB1, realVideoMetaSec);
      assert.strictEqual(stB2.uploadedVideoDurationSec, 523);
      assert.strictEqual(stB2.totalVideoDurationSec, 523);
      const resolvedB = resolveMasterVideoDurationSec({
        uploadedVideoDurationSec: stB2.uploadedVideoDurationSec,
        totalVideoDurationSec: stB2.totalVideoDurationSec,
        turns: mockSynthTurns,
        noSpeechIntervals: tiggoScript.noSpeechIntervals,
      });
      assert.strictEqual(resolvedB, 523);
      const stitchedB = stitchDialogueTurnsClient({
        turns: mockSynthTurns,
        masterAudioMode: "time_aligned",
        totalVideoDurationSec: resolvedB,
      });
      assert(
        Math.abs(stitchedB.totalDurationSeconds - 523) <= 0.1,
        `Order B (Import->Video) master MUST be 523s, got ${stitchedB.totalDurationSeconds}s`
      );

      console.log(
        `✅ [12/12] Browser Master Duration == Video Metadata (523s vs ${tiggoScript.totalDurationSec}s script): Order A (Video→Import)=${stitchedA.totalDurationSeconds}s, Order B (Import→Video)=${stitchedB.totalDurationSeconds}s`
      );
      passed++;
    }

    console.log(`\n🎉 ALL ${passed}/12 VOICE LOCK BROWSER-FLOW & AUDIT E2E TESTS PASSED (0 live TTS calls)!`);
  } finally {
    setVoiceLockFakeFaultInjectorForTesting(null);
    setTtsPayloadObserverForTesting(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.rmSync(tmpJobsDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

runTests().catch((err) => {
  console.error("❌ Voice Lock Browser-Flow test FAILED:", err);
  process.exit(1);
});
