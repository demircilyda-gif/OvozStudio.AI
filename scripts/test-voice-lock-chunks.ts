/**
 * Voice Lock короткими частями и проверка голоса (DUBBING_FAKE_TTS=1, 0 реальных вызовов API).
 * Запуск: npx tsx scripts/test-voice-lock-chunks.ts
 */
import assert from "assert";
import fs from "fs";
import path from "path";
import { parseReadyScript } from "../src/utils/readyScriptParser.ts";
import { AZIZ_VOICE_LOCK_M2, VERONIKA_VOICE_LOCK_F1, PREBUILT_VOICE_PROFILES } from "../src/data/voices.ts";
import { assignDistinctSpeakerVoices } from "../src/utils/voiceLockClientHelpers.ts";
import {
  planVoiceLockChunks,
  VOICE_LOCK_CHUNK_MAX_CHARS,
  VOICE_LOCK_CHUNK_MAX_SEC,
} from "../src/utils/voiceLockChunks.ts";
import {
  setTtsPayloadObserverForTesting,
  type BatchInputTurn,
  type ResolvedBatchSpeaker,
  type TtsPayloadObservation,
} from "../server/services/dubbing/batchDialogueEngine.ts";
import {
  measureChunkPitch,
  setVoiceLockFakeFaultInjectorForTesting,
  synthesizeDialogueInVoiceLockMode,
  type VoiceLockFakeFault,
} from "../server/services/dubbing/voiceLockEngine.ts";
import {
  computePitchAnchorHz,
  evaluateChunkDrift,
  parseIdentityVerdict,
} from "../server/services/dubbing/voiceDriftGate.ts";
import { extractRawPcm24k, PCM_BYTES_PER_SEC } from "../server/services/dubbing/batchAudioSlicer.ts";

process.env.DUBBING_FAKE_TTS = "1";
delete process.env.VOICE_LOCK_CHUNKED;

const root = process.cwd();
const script: any = parseReadyScript(
  fs.readFileSync(path.join(root, "scripts/fixtures/01_tiggo_8_hybrid_uz_dublyaj_v4.txt"), "utf8")
);
const turns: BatchInputTurn[] = script.turns.map((t: any, index: number) => ({
  id: t.id || `t${index}`,
  index,
  speakerId: t.speakerId,
  speakerName: t.speakerName,
  text: t.text,
  cleanSpeechText: t.text,
  style: "",
  startSec: t.startSec,
  endSec: t.endSec,
  gapAfterSec: t.gapAfterSec,
  intonationRu: t.intonationRu,
  rawTurn: t,
}));
const speaker = (id: string, p: typeof AZIZ_VOICE_LOCK_M2): ResolvedBatchSpeaker => ({
  speakerId: id,
  speakerName: p.name,
  baseVoice: p.baseVoice,
  voiceId: p.voiceId,
  voiceType: "prompted",
  identityVersion: p.identityVersion,
  gender: p.gender as "male" | "female",
  isCloned: true,
  baseSpeechStyle: "",
});
const speakerMap = new Map([
  ["HOST_1", speaker("HOST_1", AZIZ_VOICE_LOCK_M2)],
  ["HOST_2", speaker("HOST_2", VERONIKA_VOICE_LOCK_F1)],
]);

async function run(fault?: (speakerId: string) => VoiceLockFakeFault | null) {
  const requests: TtsPayloadObservation[] = [];
  setTtsPayloadObserverForTesting((o) => requests.push(o));
  setVoiceLockFakeFaultInjectorForTesting(fault ? ({ speaker }) => fault(speaker.speakerId) : null);
  try {
    const res = await synthesizeDialogueInVoiceLockMode({} as any, {
      turns,
      speakerMap,
      strictTimeWindow: true,
      useDeliveryEmotions: false,
      bypassCache: true,
    });
    return { res, requests };
  } finally {
    setTtsPayloadObserverForTesting(null);
    setVoiceLockFakeFaultInjectorForTesting(null);
  }
}

const cases: Array<[string, () => void | Promise<void>]> = [
  [
    "план частей: лимиты, порядок, без хвостов, длинная реплика не режется",
    () => {
      const texts = turns.filter((t) => t.speakerId === "HOST_1").map((t) => t.text);
      const plan = planVoiceLockChunks(texts);
      assert.ok(plan.length > 1);
      assert.strictEqual(plan[0].start, 0);
      assert.strictEqual(plan[plan.length - 1].end, texts.length);
      plan.forEach((c, i) => {
        if (i) assert.strictEqual(c.start, plan[i - 1].end);
        assert.ok(c.chars <= VOICE_LOCK_CHUNK_MAX_CHARS && c.estimatedSec <= VOICE_LOCK_CHUNK_MAX_SEC);
      });
      const secs = plan.map((c) => c.estimatedSec);
      assert.ok(Math.min(...secs) > Math.max(...secs) * 0.6, `неровные части: ${secs}`);
      assert.deepStrictEqual(planVoiceLockChunks([]), []);
      const long = planVoiceLockChunks(["a", "x".repeat(3000), "b"]);
      assert.deepStrictEqual(long.map((c) => [c.start, c.end]), [[0, 1], [1, 2], [2, 3]]);
    },
  ],
  [
    "все запросы спикера идут одним voice_..., с пустым style и в пределах лимита",
    async () => {
      const { res, requests } = await run();
      assert.ok(res.overallSuccess, JSON.stringify(res.speakerTracks.map((t) => t.failureReasons)));
      assert.strictEqual(res.turns.length, turns.length);
      assert.strictEqual(res.ttsCallsUsed, requests.length);
      for (const [id, sp] of speakerMap) {
        const own = requests.filter((r) => r.speakerId === id);
        assert.ok(own.length > 1);
        for (const r of own) {
          assert.deepStrictEqual(r.voiceConfig, { voice: sp.voiceId });
          assert.strictEqual(r.usedMultiSpeaker, false);
          assert.ok(r.parts.every((p) => p.style === "" && !("speaker" in p)));
          assert.ok(r.parts.reduce((a, p) => a + p.text.length, 0) <= VOICE_LOCK_CHUNK_MAX_CHARS);
        }
        const sent = own.reduce((a, r) => a + r.parts.length, 0);
        assert.strictEqual(sent, turns.filter((t) => t.speakerId === id).length);
      }
    },
  ],
  [
    "сдвиг тона в одной части: переозвучена только она, трек принят",
    async () => {
      const base = (await run()).requests.length;
      const { res, requests } = await run((id) =>
        id === "HOST_2"
          ? { chunkPitchMultiplier: (c, attempt) => (c === 1 && attempt === 0 ? 2 ** (-3.7 / 12) : 1) }
          : null
      );
      assert.strictEqual(requests.length, base + 1);
      const chunks = res.speakerTracks.find((t) => t.speakerId === "HOST_2")!.chunks!;
      assert.deepStrictEqual(chunks.map((c) => c.attempts), chunks.map((_, i) => (i === 1 ? 2 : 1)));
      assert.ok(res.overallSuccess);
    },
  ],
  [
    "голос не вернулся за 2 дубля: часть помечена, успех не заявлен, второй спикер цел",
    async () => {
      const { res } = await run((id) =>
        id === "HOST_2" ? { chunkPitchMultiplier: (c) => (c === 1 ? 2 ** (-3.7 / 12) : 1) } : null
      );
      const track = res.speakerTracks.find((t) => t.speakerId === "HOST_2")!;
      const bad = track.chunks!.filter((c) => !c.ok);
      assert.deepStrictEqual(bad.map((c) => [c.chunkIndex, c.attempts]), [[1, 3]]);
      assert.strictEqual(track.status, "failed");
      assert.strictEqual(res.overallSuccess, false);
      assert.ok(track.failureReasons.some((r) => r.startsWith("voice_drift")));
      const flagged = track.turnDetails.filter((d) => d.listenReasons?.some((r) => r.includes("голос отличается")));
      assert.strictEqual(flagged.length, bad[0].endTurnIndex - bad[0].startTurnIndex);
      assert.strictEqual(res.speakerTracks.find((t) => t.speakerId === "HOST_1")!.status, "ok");
    },
  ],
  [
    "реальные дорожки Gemini: уход голоса Вероники найден, ровный Азиз принят",
    () => {
      const check = (file: string, gender: "male" | "female") => {
        const pcm = extractRawPcm24k(fs.readFileSync(path.join(root, "public/audio/voice-lock-stage2", file)));
        const total = pcm.length / PCM_BYTES_PER_SEC;
        const n = Math.round(total / 55);
        const cut = (i: number) => Math.floor(((i * total) / n) * 24000) * 2;
        const chunks = Array.from({ length: n }, (_, i) => measureChunkPitch(pcm.subarray(cut(i), cut(i + 1)), gender));
        const anchor = computePitchAnchorHz(chunks.flatMap((c) => c.windows));
        const v = chunks.map((c) => evaluateChunkDrift(c, anchor));
        console.log(`     ${file}: эталон ${anchor} Гц; ` + chunks.map((c, i) => `${c.f0Hz} Гц (${v[i].chunkSemitones}/${v[i].worstWindowSemitones} пт) ${v[i].ok ? "ok" : "УШЁЛ"}`).join(", "));
        return v;
      };
      assert.ok(check("tiggo8-veronika-F1-raw.wav", "female").some((v) => !v.ok));
      assert.ok(check("tiggo8-aziz-M2-raw.wav", "male").every((v) => v.ok));
    },
  ],
  [
    "строгий судья: пропуск, дубль, строка 'false', низкая уверенность = провал",
    () => {
      const good = {
        sameSpeakerBeginning: true, sameSpeakerMiddle: true, sameSpeakerEnd: true,
        driftDetected: false, confidence: 0.95,
        windowResults: [0, 1, 2].map((windowIndex) => ({ windowIndex, sameSpeaker: true })),
      };
      assert.strictEqual(parseIdentityVerdict(good, 3).passed, true);
      const missing = parseIdentityVerdict(good, 4);
      assert.strictEqual(missing.passed, false);
      assert.deepStrictEqual(missing.missingWindows, [3]);
      const bad = [
        { ...good, confidence: 0.3 },
        { ...good, sameSpeakerEnd: "false" },
        { ...good, driftDetected: undefined },
        { ...good, windowResults: [{ windowIndex: 1, sameSpeaker: false }, ...good.windowResults] },
        {},
        null,
      ];
      for (const b of bad) assert.strictEqual(parseIdentityVerdict(b, 3).passed, false);
    },
  ],
  [
    "два спикера одного пола получают разные голоса",
    () => {
      const voices = PREBUILT_VOICE_PROFILES;
      const prefer = (g: "male" | "female") => voices.find((v) => v.gender === g && !v.id.startsWith("voice_"));
      for (const g of ["male", "female"] as const) {
        const { voice1, voice2 } = assignDistinctSpeakerVoices({ voices, sp1Gender: g, sp2Gender: g, prefer });
        assert.ok(voice1 && voice2);
        assert.notStrictEqual(voice1.id, voice2.id);
        assert.notStrictEqual(voice1.baseVoice, voice2.baseVoice);
        assert.strictEqual(voice2.gender, g);
      }
    },
  ],
];

let failed = 0;
for (const [name, fn] of cases) {
  try {
    await fn();
    console.log(`✔ ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`✘ ${name}\n${err?.stack || err}`);
  }
}
console.log(`${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
