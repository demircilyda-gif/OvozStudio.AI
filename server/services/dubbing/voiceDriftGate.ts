/**
 * Объективная проверка постоянства голоса между частями Voice Lock по высоте тона (F0).
 * Не зависит от LLM-судьи. Ограничение: смену тембра при той же высоте тона она не видит,
 * это остаётся задачей Identity QA.
 */
export const VOICE_DRIFT_MAX_CHUNK_SEMITONES = Number(
  process.env.VOICE_LOCK_MAX_CHUNK_SEMITONES || 2.0
);
/** Короткие окна естественно колеблются сильнее, поэтому порог мягче */
export const VOICE_DRIFT_MAX_WINDOW_SEMITONES = Number(
  process.env.VOICE_LOCK_MAX_WINDOW_SEMITONES || 3.5
);
export const VOICE_DRIFT_MIN_WINDOW_SEC = 8;

export interface VoicePitchSegment {
  f0Hz: number;
  durSec: number;
}

export interface VoiceChunkPitch extends VoicePitchSegment {
  /** Окна ~15–20 с внутри части: ловят смену голоса в середине запроса */
  windows: VoicePitchSegment[];
}

export interface VoiceDriftVerdict {
  ok: boolean;
  /** Отклонение части от эталона, полутоны (0, если тон не измерен) */
  chunkSemitones: number;
  /** Самое большое отклонение окна внутри части, полутоны */
  worstWindowSemitones: number;
  /** Чем меньше, тем ближе к эталону; для выбора лучшего дубля */
  score: number;
}

export function semitonesBetween(f0Hz: number, refHz: number): number {
  return f0Hz > 0 && refHz > 0 ? 12 * Math.log2(f0Hz / refHz) : 0;
}

/** Медиана F0, взвешенная по длительности: эталон задаёт голос, который звучит большую часть трека. */
export function computePitchAnchorHz(segments: VoicePitchSegment[]): number {
  const valid = segments
    .filter((s) => s.f0Hz > 0 && s.durSec > 0)
    .sort((a, b) => a.f0Hz - b.f0Hz);
  const total = valid.reduce((acc, s) => acc + s.durSec, 0);
  let seen = 0;
  for (const s of valid) {
    seen += s.durSec;
    if (seen >= total / 2) return s.f0Hz;
  }
  return 0;
}

export function evaluateChunkDrift(chunk: VoiceChunkPitch, anchorHz: number): VoiceDriftVerdict {
  const chunkSemitones = semitonesBetween(chunk.f0Hz, anchorHz);
  let worstWindowSemitones = 0;
  for (const w of chunk.windows) {
    if (w.durSec < VOICE_DRIFT_MIN_WINDOW_SEC) continue;
    const d = semitonesBetween(w.f0Hz, anchorHz);
    if (Math.abs(d) > Math.abs(worstWindowSemitones)) worstWindowSemitones = d;
  }
  const chunkRatio = Math.abs(chunkSemitones) / VOICE_DRIFT_MAX_CHUNK_SEMITONES;
  const windowRatio = Math.abs(worstWindowSemitones) / VOICE_DRIFT_MAX_WINDOW_SEMITONES;
  const score = Math.max(chunkRatio, windowRatio);
  // Тон длинной части не измерился: голос не подтверждён
  const unmeasured = anchorHz > 0 && chunk.f0Hz <= 0 && chunk.durSec >= VOICE_DRIFT_MIN_WINDOW_SEC;
  const round = (v: number) => Math.round(v * 100) / 100;
  return {
    ok: !unmeasured && score <= 1,
    chunkSemitones: round(chunkSemitones),
    worstWindowSemitones: round(worstWindowSemitones),
    score: unmeasured ? Infinity : score,
  };
}

export interface ParsedIdentityVerdict {
  sameSpeakerBeginning: boolean;
  sameSpeakerMiddle: boolean;
  sameSpeakerEnd: boolean;
  driftDetected: boolean;
  confidence: number;
  explanationRu: string;
  windows: Map<number, { sameSpeaker: boolean; issueRu?: string }>;
  missingWindows: number[];
  passed: boolean;
}

export const IDENTITY_MIN_CONFIDENCE = 0.6;

/** Строгий разбор ответа LLM-судьи: всё, что не подтверждено явно, считается непройденным. */
export function parseIdentityVerdict(raw: any, windowCount: number): ParsedIdentityVerdict {
  const windows = new Map<number, { sameSpeaker: boolean; issueRu?: string }>();
  for (const item of Array.isArray(raw?.windowResults) ? raw.windowResults : []) {
    const wi = Number(item?.windowIndex);
    if (!Number.isInteger(wi) || wi < 0 || wi >= windowCount) continue;
    const issueRu =
      typeof item.issueRu === "string" && item.issueRu.trim() ? item.issueRu.trim() : undefined;
    const prev = windows.get(wi);
    // Повтор окна: достаточно одного отрицательного ответа
    windows.set(wi, {
      sameSpeaker: item.sameSpeaker === true && (prev?.sameSpeaker ?? true),
      issueRu: issueRu ?? prev?.issueRu,
    });
  }
  const missingWindows: number[] = [];
  for (let i = 0; i < windowCount; i++) if (!windows.has(i)) missingWindows.push(i);

  const conf = Number(raw?.confidence);
  const confidence = Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0;
  const sameSpeakerBeginning = raw?.sameSpeakerBeginning === true;
  const sameSpeakerMiddle = raw?.sameSpeakerMiddle === true;
  const sameSpeakerEnd = raw?.sameSpeakerEnd === true;
  const driftDetected = raw?.driftDetected !== false;
  return {
    sameSpeakerBeginning,
    sameSpeakerMiddle,
    sameSpeakerEnd,
    driftDetected,
    confidence,
    explanationRu: String(raw?.explanationRu || "").trim() || "Нет пояснения.",
    windows,
    missingWindows,
    passed:
      sameSpeakerBeginning &&
      sameSpeakerMiddle &&
      sameSpeakerEnd &&
      !driftDetected &&
      confidence >= IDENTITY_MIN_CONFIDENCE &&
      missingWindows.length === 0 &&
      [...windows.values()].every((w) => w.sameSpeaker),
  };
}
