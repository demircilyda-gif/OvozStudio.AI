/**
 * Voice Lock: деление трека одного спикера на короткие запросы TTS.
 *
 * Gemini 3.8 Flash TTS может менять голос внутри длинного запроса (примерно каждые ~500 токенов),
 * поэтому трек спикера озвучивается частями ниже этой границы, всегда одним и тем же voice_... ID.
 * Модуль чистый (без Node/DOM): используется сервером для синтеза и браузером для прогноза квоты.
 */
export const VOICE_LOCK_CHUNK_MAX_CHARS = 1200;
export const VOICE_LOCK_CHUNK_MAX_SEC = 65;

export interface VoiceLockChunkRange {
  chunkIndex: number;
  /** Индекс первой реплики (включительно) в списке реплик спикера */
  start: number;
  /** Индекс после последней реплики (не включительно) */
  end: number;
  chars: number;
  estimatedSec: number;
}

/** Консервативная оценка длительности речи: слоги / 4.8 + пауза 0.35 с. */
export function estimateVoiceLockTurnSec(text: string): number {
  const syllables = (String(text || '').replace(/<[^>]+>/g, ' ').match(/[aeiouöüаеёиоуыэюяў]/gi) || []).length;
  return Math.max(0.35, Math.max(1, syllables) / 4.8) + 0.35;
}

/**
 * Делит реплики на минимальное число частей в пределах лимитов и выравнивает их по длине,
 * чтобы не оставалось короткого «хвоста». Реплика никогда не режется: если она одна длиннее
 * лимита, она становится отдельной частью.
 */
export function planVoiceLockChunks(
  texts: string[],
  options: { maxChars?: number; maxSec?: number } = {}
): VoiceLockChunkRange[] {
  const n = texts.length;
  if (n === 0) return [];
  const maxChars = options.maxChars ?? VOICE_LOCK_CHUNK_MAX_CHARS;
  const maxSec = options.maxSec ?? VOICE_LOCK_CHUNK_MAX_SEC;

  const chars = [0];
  const secs = [0];
  for (const t of texts) {
    chars.push(chars[chars.length - 1] + t.length);
    secs.push(secs[secs.length - 1] + estimateVoiceLockTurnSec(t));
  }
  const fits = (i: number, j: number) =>
    j - i === 1 || (chars[j] - chars[i] <= maxChars && secs[j] - secs[i] <= maxSec + 1e-9);

  // best[j] = [число частей, сумма квадратов длительностей]; сравнение лексикографическое
  const best: Array<[number, number]> = [[0, 0]];
  const parent: number[] = [0];
  for (let j = 1; j <= n; j++) {
    best[j] = [Infinity, Infinity];
    parent[j] = j - 1;
    for (let i = j - 1; i >= 0 && fits(i, j); i--) {
      const count = best[i][0] + 1;
      const cost = best[i][1] + (secs[j] - secs[i]) ** 2;
      if (count < best[j][0] || (count === best[j][0] && cost < best[j][1])) {
        best[j] = [count, cost];
        parent[j] = i;
      }
    }
  }

  const ranges: Array<[number, number]> = [];
  for (let j = n; j > 0; j = parent[j]) ranges.push([parent[j], j]);
  return ranges.reverse().map(([start, end], chunkIndex) => ({
    chunkIndex,
    start,
    end,
    chars: chars[end] - chars[start],
    estimatedSec: Math.round((secs[end] - secs[start]) * 100) / 100,
  }));
}
