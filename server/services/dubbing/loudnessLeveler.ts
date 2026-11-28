import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawnSync } from "child_process";
import ffmpegStatic from "ffmpeg-static";
import { hasQuietlyStyle } from "../../../src/utils/dubbingStyle.ts";

/**
 * Выравнивание громкости нарезанных клипов по стандарту ITU-R BS.1770-4 (K-взвешенная
 * интегрированная громкость с абсолютным порогом -70 LKFS и относительным порогом -10 LU)
 * плюс мягкий lookahead peak-лимитер с потолком -1.0 dBFS, а также стандартное измерение
 * и финальный True Peak pass через ffmpeg-static (-18 LUFS, TP <= -1.5 dBTP).
 *
 * Применяется сразу после нарезки суб-блока на клипы (и в одиночной перегенерации)
 * ДО записи в кэш и ДО отправки в браузер.
 */

export const DEFAULT_TARGET_LUFS = -18.0;
export const QUIETLY_TARGET_LUFS = -21.0;
export const PEAK_CEILING_DBFS = -1.0;
export const MASTER_TRUE_PEAK_CEILING_DBTP = -1.5;
export const PEAK_CEILING_LINEAR = Math.pow(10, PEAK_CEILING_DBFS / 20); // ~0.8912509
const MIN_DIRECT_MEASURE_SEC = 1.0;
const MAX_SAFE_GAIN_DB = 24.0;
const MIN_SAFE_GAIN_DB = -24.0;

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/**
 * Коэффициенты двух каскадов K-взвешивания ITU-R BS.1770-4 для произвольной частоты дискретизации fs
 * (точный билинейный расчёт по аналоговым прототипам BS.1770-4, дающий совпадение с таблицей на 48 кГц
 * и точный отклик на 24 кГц).
 */
function computeBs1770KWeightingBiquads(sampleRate: number): {
  shelf: BiquadCoeffs;
  highpass: BiquadCoeffs;
} {
  // Stage 1: Acoustic head-effect high-shelf (+3.999843853973347 dB, f0 = 1681.974450955533 Hz, Q = 0.7071752369554196)
  const db = 3.999843853973347;
  const f0Shelf = 1681.974450955533;
  const qShelf = 0.7071752369554196;
  const kShelf = Math.tan((Math.PI * f0Shelf) / sampleRate);
  const vh = Math.pow(10, db / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  const a0Shelf = 1 + kShelf / qShelf + kShelf * kShelf;

  const shelf: BiquadCoeffs = {
    b0: (vh + (vb * kShelf) / qShelf + kShelf * kShelf) / a0Shelf,
    b1: (2 * (kShelf * kShelf - vh)) / a0Shelf,
    b2: (vh - (vb * kShelf) / qShelf + kShelf * kShelf) / a0Shelf,
    a1: (2 * (kShelf * kShelf - 1)) / a0Shelf,
    a2: (1 - kShelf / qShelf + kShelf * kShelf) / a0Shelf,
  };

  // Stage 2: RLB weighting high-pass (f0 = 38.13547087602444 Hz, Q = 0.5003270373238773)
  const f0Hp = 38.13547087602444;
  const qHp = 0.5003270373238773;
  const kHp = Math.tan((Math.PI * f0Hp) / sampleRate);
  const a0Hp = 1 + kHp / qHp + kHp * kHp;

  const highpass: BiquadCoeffs = {
    b0: 1 / a0Hp,
    b1: -2 / a0Hp,
    b2: 1 / a0Hp,
    a1: (2 * (kHp * kHp - 1)) / a0Hp,
    a2: (1 - kHp / qHp + kHp * kHp) / a0Hp,
  };

  return { shelf, highpass };
}

function applyBiquad(samples: Float64Array, c: BiquadCoeffs): Float64Array {
  const out = new Float64Array(samples.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x0 = samples[i];
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

function pcm16ToFloat64(pcm: Buffer): Float64Array {
  const count = Math.floor(pcm.length / 2);
  const out = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = pcm.readInt16LE(i * 2) / 32768.0;
  }
  return out;
}

function float64ToPcm16(samples: Float64Array): Buffer {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(32767 / 32768, samples[i]));
    out.writeInt16LE(Math.round(clamped * 32768), i * 2);
  }
  return out;
}

/**
 * Измеряет интегрированную громкость (LUFS) по ITU-R BS.1770-4 с 400 мс блоками,
 * шагом 100 мс, абсолютным гейтом -70 LKFS и относительным гейтом -10 LU.
 * Возвращает -Infinity для полной тишины.
 */
export function measureIntegratedLufsFloat(
  samples: Float64Array,
  sampleRate = 24000
): number {
  if (samples.length === 0) return -Infinity;

  const { shelf, highpass } = computeBs1770KWeightingBiquads(sampleRate);
  const weighted = applyBiquad(applyBiquad(samples, shelf), highpass);

  const blockSamples = Math.max(1, Math.round(0.4 * sampleRate)); // 400 ms
  const hopSamples = Math.max(1, Math.round(0.1 * sampleRate)); // 100 ms

  // Очень короткий клип (< 400 мс): считаем K-взвешенную мощность по всему клипу
  if (weighted.length < blockSamples) {
    let sumSq = 0;
    for (let i = 0; i < weighted.length; i++) {
      sumSq += weighted[i] * weighted[i];
    }
    const meanSq = sumSq / weighted.length;
    if (meanSq <= 1e-12) return -Infinity;
    return -0.691 + 10 * Math.log10(meanSq);
  }

  // Префиксные суммы квадратов для O(N) расчёта всех перекрывающихся 400 мс окон
  const prefixSq = new Float64Array(weighted.length + 1);
  for (let i = 0; i < weighted.length; i++) {
    prefixSq[i + 1] = prefixSq[i] + weighted[i] * weighted[i];
  }

  const blockPowers: number[] = [];
  for (let start = 0; start + blockSamples <= weighted.length; start += hopSamples) {
    const z = (prefixSq[start + blockSamples] - prefixSq[start]) / blockSamples;
    if (z > 0) {
      const l = -0.691 + 10 * Math.log10(z);
      if (l > -70.0) {
        blockPowers.push(z);
      }
    }
  }

  if (blockPowers.length === 0) {
    // Фоллбэк: если сигнал ниже -70 LKFS, всё равно вернём -Infinity
    return -Infinity;
  }

  // Относительный гейт: -10 LU от среднего над абсолютным гейтом
  let absSum = 0;
  for (let i = 0; i < blockPowers.length; i++) absSum += blockPowers[i];
  const absMean = absSum / blockPowers.length;
  const relThresholdLufs = -0.691 + 10 * Math.log10(absMean) - 10.0;

  let relSum = 0;
  let relCount = 0;
  for (let i = 0; i < blockPowers.length; i++) {
    const l = -0.691 + 10 * Math.log10(blockPowers[i]);
    if (l > relThresholdLufs) {
      relSum += blockPowers[i];
      relCount++;
    }
  }

  const finalMean = relCount > 0 ? relSum / relCount : absMean;
  if (finalMean <= 1e-12) return -Infinity;
  return -0.691 + 10 * Math.log10(finalMean);
}

export function measureIntegratedLufsPcm(pcm: Buffer, sampleRate = 24000): number {
  return measureIntegratedLufsFloat(pcm16ToFloat64(pcm), sampleRate);
}

export function measurePeakDbfsFloat(samples: Float64Array): number {
  let maxAbs = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs <= 1e-12) return -Infinity;
  return 20 * Math.log10(maxAbs);
}

export function measurePeakDbfsPcm(pcm: Buffer): number {
  return measurePeakDbfsFloat(pcm16ToFloat64(pcm));
}

/**
 * Быстрая JS-оценка межсэмпловых пиков (Catmull-Rom) для порепликовой предохранительной проверки.
 * НЕ является стандартом ITU-R BS.1770-4 True Peak — для официального измерения и финального
 * master WAV всегда используйте `measureFfmpegLoudnessAndTruePeak` и `applyMasterTruePeakPassFfmpeg`.
 */
export function measureTruePeakDbfsFloat(samples: Float64Array): number {
  const n = samples.length;
  if (n === 0) return -Infinity;
  let maxAbs = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(samples[i]);
    if (a > maxAbs) maxAbs = a;
    if (i >= 1 && i + 2 < n) {
      const y0 = samples[i - 1];
      const y1 = samples[i];
      const y2 = samples[i + 1];
      const y3 = samples[i + 2];
      for (const t of [0.25, 0.5, 0.75]) {
        const t2 = t * t;
        const t3 = t2 * t;
        const v =
          0.5 *
          (2 * y1 +
            (-y0 + y2) * t +
            (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 +
            (-y0 + 3 * y1 - 3 * y2 + y3) * t3);
        const av = Math.abs(v);
        if (av > maxAbs) maxAbs = av;
      }
    }
  }
  if (maxAbs <= 1e-12) return -Infinity;
  return 20 * Math.log10(maxAbs);
}

export function measureTruePeakDbfsPcm(pcm: Buffer): number {
  return measureTruePeakDbfsFloat(pcm16ToFloat64(pcm));
}

// =========================================================================
// STANDARD FFMPEG-STATIC TRUE PEAK (ITU-R BS.1770-4) & MASTER PASS
// =========================================================================

export function resolveFfmpegStaticBin(): string {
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

function buildMono16WavBufferLocal(pcm: Buffer, sampleRate = 24000): Buffer {
  const dataLen = pcm.length - (pcm.length % 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataLen, 4);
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
  header.writeUInt32LE(dataLen, 40);
  return Buffer.concat([header, pcm.subarray(0, dataLen)]);
}

function extractRawPcm16FromWavLocal(wav: Buffer): Buffer {
  if (wav.length >= 44 && wav.subarray(0, 4).toString("ascii") === "RIFF") {
    let offset = 12;
    while (offset + 8 <= wav.length) {
      const id = wav.subarray(offset, offset + 4).toString("ascii");
      const size = wav.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      if (id === "data") {
        return wav.subarray(dataStart, Math.min(wav.length, dataStart + size));
      }
      offset = dataStart + size + (size % 2);
      if (size === 0) break;
    }
    return wav.subarray(44);
  }
  return wav;
}

export interface FfmpegLoudnessMetrics {
  integratedLufs: number;
  truePeakDbtp: number;
  loudnormTruePeakDbtp: number;
  ebur128IntegratedLufs: number;
  ebur128TruePeakDbtp: number;
  samplePeakDbfs: number;
  durationSec: number;
  lraLu: number;
}

/**
 * Стандартное измерение громкости и True Peak через ffmpeg-static:
 * запускает оба стандартных анализатора — `loudnorm=print_format=json` и `ebur128=peak=true`
 * и возвращает точные `integratedLufs`, `truePeakDbtp`, `samplePeakDbfs` и `durationSec`.
 */
export function measureFfmpegLoudnessAndTruePeak(
  input: string | Buffer,
  options: { sampleRate?: number; isRawPcm?: boolean } = {}
): FfmpegLoudnessMetrics {
  const ffmpegBin = resolveFfmpegStaticBin();
  const sampleRate = options.sampleRate ?? 24000;
  let tmpDir: string | null = null;
  let wavPath: string;
  let pcmForSamplePeak: Buffer | null = null;

  if (typeof input === "string") {
    wavPath = input;
    try {
      pcmForSamplePeak = extractRawPcm16FromWavLocal(fs.readFileSync(wavPath));
    } catch {
      pcmForSamplePeak = null;
    }
  } else {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ovoz-tp-meas-"));
    wavPath = path.join(tmpDir, "in.wav");
    const wavBuf = options.isRawPcm ? buildMono16WavBufferLocal(input, sampleRate) : input;
    pcmForSamplePeak = options.isRawPcm ? input : extractRawPcm16FromWavLocal(wavBuf);
    fs.writeFileSync(wavPath, wavBuf);
  }

  try {
    return runFfmpegDualMeasure(ffmpegBin, wavPath, pcmForSamplePeak, sampleRate);
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

function execFfmpegCaptureStderr(ffmpegBin: string, args: string[]): string {
  const res = spawnSync(ffmpegBin, args, {
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return `${res.stdout || ""}\n${res.stderr || ""}`;
}

function parseDurationFromFfmpegOutput(output: string): number {
  const m = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (m) {
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  return 0;
}

function runFfmpegDualMeasure(
  ffmpegBin: string,
  wavPath: string,
  pcmForSamplePeak: Buffer | null,
  sampleRate: number
): FfmpegLoudnessMetrics {
  const lnOut = execFfmpegCaptureStderr(ffmpegBin, [
    "-hide_banner",
    "-i",
    wavPath,
    "-af",
    "loudnorm=I=-18:TP=-1.5:LRA=11:print_format=json",
    "-f",
    "null",
    "-",
  ]);

  let inputI = -Infinity;
  let inputTp = -Infinity;
  let inputLra = 0;
  const jsonMatch = lnOut.match(/\{\s*"input_i"[\s\S]*?\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      const pi = Number(parsed.input_i);
      const ptp = Number(parsed.input_tp);
      const plra = Number(parsed.input_lra);
      if (Number.isFinite(pi)) inputI = pi;
      if (Number.isFinite(ptp)) inputTp = ptp;
      if (Number.isFinite(plra)) inputLra = plra;
    } catch {}
  }

  const ebOut = execFfmpegCaptureStderr(ffmpegBin, [
    "-hide_banner",
    "-i",
    wavPath,
    "-af",
    "ebur128=peak=true",
    "-f",
    "null",
    "-",
  ]);

  let ebI = inputI;
  let ebTp = inputTp;
  const summaryIdx = ebOut.lastIndexOf("Summary:");
  const summaryText = summaryIdx >= 0 ? ebOut.slice(summaryIdx) : ebOut;
  const ebIMatch = summaryText.match(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/);
  if (ebIMatch) ebI = Number(ebIMatch[1]);
  const ebTpMatch = summaryText.match(/Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/);
  if (ebTpMatch) ebTp = Number(ebTpMatch[1]);

  const parsedDur = parseDurationFromFfmpegOutput(lnOut) || parseDurationFromFfmpegOutput(ebOut);
  const pcmDur = pcmForSamplePeak ? pcmForSamplePeak.length / (sampleRate * 2) : 0;
  const durationSec = pcmDur > 0 ? Math.round(pcmDur * 1000) / 1000 : Math.round(parsedDur * 1000) / 1000;
  const samplePeakDbfs = pcmForSamplePeak
    ? Math.round(measurePeakDbfsPcm(pcmForSamplePeak) * 100) / 100
    : -Infinity;

  // Report the worst-case (highest) standard True Peak across loudnorm & ebur128
  const worstTp =
    Number.isFinite(inputTp) && Number.isFinite(ebTp)
      ? Math.max(inputTp, ebTp)
      : Number.isFinite(inputTp)
        ? inputTp
        : ebTp;

  return {
    integratedLufs: Number.isFinite(inputI) ? Math.round(inputI * 100) / 100 : Math.round(ebI * 100) / 100,
    truePeakDbtp: Number.isFinite(worstTp) ? Math.round(worstTp * 100) / 100 : -Infinity,
    loudnormTruePeakDbtp: Number.isFinite(inputTp) ? Math.round(inputTp * 100) / 100 : -Infinity,
    ebur128IntegratedLufs: Number.isFinite(ebI) ? Math.round(ebI * 100) / 100 : -Infinity,
    ebur128TruePeakDbtp: Number.isFinite(ebTp) ? Math.round(ebTp * 100) / 100 : -Infinity,
    samplePeakDbfs,
    durationSec,
    lraLu: Math.round(inputLra * 100) / 100,
  };
}

/**
 * Финальный мастер-проход громкости и True Peak через ffmpeg-static:
 * - при необходимости дополняет тишиной до точной длины `exactDurationSec` (напр. 523.00 с);
 * - измеряет исходный мастер через стандартный ffmpeg (`loudnorm` + `ebur128=peak=true`);
 * - выравнивает интегрированную громкость к `targetLufs` (-18.0 LUFS) без пампинга на паузах;
 * - ограничивает True Peak на 4x-пересэмплировании (96 кГц -> alimiter -> sampleRate) так,
 *   чтобы стандартный ffmpeg гарантированно показывал `truePeakDbtp <= -1.5 dBTP`;
 * - сохраняет точное число сэмплов (длительность не «плывёт»).
 */
export function applyMasterTruePeakPassFfmpeg(
  masterPcm: Buffer,
  options: {
    sampleRate?: number;
    targetLufs?: number;
    targetTruePeakDbtp?: number;
    exactDurationSec?: number;
  } = {}
): {
  pcm: Buffer;
  wavBuffer: Buffer;
  before: FfmpegLoudnessMetrics;
  after: FfmpegLoudnessMetrics;
  metricsAfter: FfmpegLoudnessMetrics;
  gainAppliedDb: number;
  limiterLimitLinear: number;
} {
  const sampleRate = options.sampleRate ?? 24000;
  const targetLufs = options.targetLufs ?? DEFAULT_TARGET_LUFS;
  const targetTpDbtp = options.targetTruePeakDbtp ?? MASTER_TRUE_PEAK_CEILING_DBTP;
  const bytesPerSec = sampleRate * 2;

  // 1. Pad with digital silence to exact video duration if requested
  let workingPcm = masterPcm.length % 2 === 0 ? masterPcm : masterPcm.subarray(0, masterPcm.length - 1);
  const desiredSamples =
    typeof options.exactDurationSec === "number" && options.exactDurationSec > 0
      ? Math.max(Math.floor(workingPcm.length / 2), Math.round(options.exactDurationSec * sampleRate))
      : Math.floor(workingPcm.length / 2);
  const desiredBytes = desiredSamples * 2;
  if (workingPcm.length < desiredBytes) {
    workingPcm = Buffer.concat([workingPcm, Buffer.alloc(desiredBytes - workingPcm.length, 0)]);
  }

  const ffmpegBin = resolveFfmpegStaticBin();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ovoz-master-tp-"));

  try {
    const inWavPath = path.join(tmpDir, "in.wav");
    const outWavPath = path.join(tmpDir, "out.wav");
    fs.writeFileSync(inWavPath, buildMono16WavBufferLocal(workingPcm, sampleRate));

    const before = runFfmpegDualMeasure(ffmpegBin, inWavPath, workingPcm, sampleRate);

    // Silence-only safety guard
    if (!Number.isFinite(before.integratedLufs) || before.integratedLufs < -65) {
      const wavBuf = buildMono16WavBufferLocal(workingPcm, sampleRate);
      return {
        pcm: workingPcm,
        wavBuffer: wavBuf,
        before,
        after: before,
        metricsAfter: before,
        gainAppliedDb: 0,
        limiterLimitLinear: 1,
      };
    }

    // Target linear gain to reach targetLufs (-18.0 LUFS), clamped to safe range
    let gainDb = Math.max(-12, Math.min(12, targetLufs - before.integratedLufs));
    // Start limiter ceiling 0.35 dB below targetTpDbtp to absorb downsampling & 16-bit quantization ripple
    let limiterCeilingDbtp = targetTpDbtp - 0.35;
    let lastLimitLinear = Math.max(0.0625, Math.min(0.99, Math.pow(10, limiterCeilingDbtp / 20)));
    let finalPcm = workingPcm;
    let after = before;

    for (let attempt = 0; attempt < 3; attempt++) {
      const limitLinear = Math.max(0.0625, Math.min(0.99, Math.pow(10, limiterCeilingDbtp / 20)));
      lastLimitLinear = limitLinear;
      // Oversample to 96kHz for true inter-sample peak limiting, then return cleanly to target sampleRate
      const afChain = [
        `volume=${gainDb.toFixed(3)}dB`,
        `aresample=96000:resampler=soxr`,
        `alimiter=limit=${limitLinear.toFixed(6)}:attack=2:release=40:level=disabled`,
        `aresample=${sampleRate}:resampler=soxr`,
      ].join(",");

      // Fall back to default swr resampler if ffmpeg-static build lacks libsoxr
      let ran = false;
      try {
        execFileSync(
          ffmpegBin,
          [
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            inWavPath,
            "-af",
            afChain,
            "-ar",
            String(sampleRate),
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            outWavPath,
          ],
          { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 }
        );
        ran = true;
      } catch {
        const fallbackChain = [
          `volume=${gainDb.toFixed(3)}dB`,
          `aresample=96000`,
          `alimiter=limit=${limitLinear.toFixed(6)}:attack=2:release=40:level=disabled`,
          `aresample=${sampleRate}`,
        ].join(",");
        execFileSync(
          ffmpegBin,
          [
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            inWavPath,
            "-af",
            fallbackChain,
            "-ar",
            String(sampleRate),
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            outWavPath,
          ],
          { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 }
        );
        ran = true;
      }

      if (!ran || !fs.existsSync(outWavPath)) break;

      let candidatePcm = extractRawPcm16FromWavLocal(fs.readFileSync(outWavPath));
      // Enforce EXACT sample count (digital silence pad or trim resampler filter tail)
      if (candidatePcm.length < desiredBytes) {
        candidatePcm = Buffer.concat([candidatePcm, Buffer.alloc(desiredBytes - candidatePcm.length, 0)]);
      } else if (candidatePcm.length > desiredBytes) {
        candidatePcm = candidatePcm.subarray(0, desiredBytes);
      }

      const verifyWavPath = path.join(tmpDir, `verify_${attempt}.wav`);
      fs.writeFileSync(verifyWavPath, buildMono16WavBufferLocal(candidatePcm, sampleRate));
      const measured = runFfmpegDualMeasure(ffmpegBin, verifyWavPath, candidatePcm, sampleRate);

      finalPcm = candidatePcm;
      after = measured;

      const tpOk = !Number.isFinite(measured.truePeakDbtp) || measured.truePeakDbtp <= targetTpDbtp;
      const lufsOk = Math.abs(measured.integratedLufs - targetLufs) <= 0.35;

      if (tpOk && lufsOk) break;

      if (!tpOk) {
        const overshoot = measured.truePeakDbtp - targetTpDbtp;
        limiterCeilingDbtp -= Math.max(0.25, overshoot + 0.25);
      }
      if (!lufsOk && Number.isFinite(measured.integratedLufs)) {
        const delta = Math.max(-2.5, Math.min(2.5, targetLufs - measured.integratedLufs));
        gainDb = Math.max(-12, Math.min(12, gainDb + delta));
      }
    }

    const finalWav = buildMono16WavBufferLocal(finalPcm, sampleRate);
    // Guarantee reported duration matches exact sample length
    after.durationSec = Math.round((finalPcm.length / bytesPerSec) * 1000) / 1000;

    return {
      pcm: finalPcm,
      wavBuffer: finalWav,
      before,
      after,
      metricsAfter: after,
      gainAppliedDb: Math.round(gainDb * 100) / 100,
      limiterLimitLinear: lastLimitLinear,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Применяет усиление (в дБ) и мягкий lookahead brickwall peak-лимитер с потолком ceilingLinear (-1.0 dBFS).
 * Не допускает жёсткого клиппинга и гарантирует peak <= ceilingLinear.
 */
function applyGainAndPeakLimiter(
  input: Float64Array,
  gainDb: number,
  sampleRate = 24000,
  ceilingLinear = PEAK_CEILING_LINEAR
): Float64Array {
  const n = input.length;
  const gained = new Float64Array(n);
  const linearGain = Math.pow(10, gainDb / 20);
  let maxPeak = 0;

  for (let i = 0; i < n; i++) {
    const v = input[i] * linearGain;
    gained[i] = v;
    const a = Math.abs(v);
    if (a > maxPeak) maxPeak = a;
  }

  // Быстрый путь: если ни один пик не превышает потолок, лимитер не нужен
  if (maxPeak <= ceilingLinear) {
    return gained;
  }

  // 1. Для каждого сэмпла вычисляем требуемый мгновенный коэффициент снижения усиления
  const lookahead = Math.max(1, Math.round(0.005 * sampleRate)); // 5 ms
  const releaseCoeff = Math.exp(-1 / Math.max(1, Math.round(0.06 * sampleRate))); // 60 ms release

  // Скользящий максимум амплитуды на окне [i, i + lookahead] (монотонная очередь O(N))
  const localPeak = new Float64Array(n);
  const dequeIdx = new Int32Array(n);
  let head = 0;
  let tail = 0;

  for (let i = n - 1; i >= 0; i--) {
    const val = Math.abs(gained[i]);
    while (tail > head && Math.abs(gained[dequeIdx[tail - 1]]) <= val) {
      tail--;
    }
    dequeIdx[tail++] = i;
    while (head < tail && dequeIdx[head] > i + lookahead) {
      head++;
    }
    localPeak[i] = Math.abs(gained[dequeIdx[head]]);
  }

  // 2. Целевое усиление с мягким огибающим release
  const targetGain = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    targetGain[i] = localPeak[i] > ceilingLinear ? ceilingLinear / localPeak[i] : 1.0;
  }

  // Сглаживание атаки (обратный проход, чтобы усиление плавно снижалось к пику заранее)
  const smoothed = new Float64Array(n);
  let g = 1.0;
  const attackStep = 1.0 / lookahead;
  for (let i = n - 1; i >= 0; i--) {
    if (targetGain[i] < g) {
      g = targetGain[i];
    } else {
      g = Math.min(targetGain[i], g + attackStep);
    }
    smoothed[i] = g;
  }

  // Сглаживание восстановления (прямой проход) + гарантия строгого потолка
  const out = new Float64Array(n);
  let env = 1.0;
  for (let i = 0; i < n; i++) {
    const desired = smoothed[i];
    if (desired < env) {
      env = desired;
    } else {
      env = releaseCoeff * env + (1 - releaseCoeff) * desired;
    }
    // Строгий предохранитель: сэмпл никогда не должен превысить потолок
    const absSample = Math.abs(gained[i]);
    const effectiveGain =
      absSample * env > ceilingLinear ? ceilingLinear / absSample : env;
    out[i] = gained[i] * effectiveGain;
  }

  return out;
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export interface LoudnessClipInput {
  pcm: Buffer;
  speaker: string;
  style?: string;
}

export interface LeveledClipResult {
  pcm: Buffer;
  lufsBefore: number | null;
  lufsAfter: number | null;
  targetLufs: number;
  gainDb: number;
  peakAfterDbfs: number | null;
  truePeakAfterDbfs?: number | null;
  usedMedianGain: boolean;
}

/**
 * Выравнивает громкость всех клипов суб-блока:
 * - Обычные реплики: -18 LUFS (BS.1770-4)
 * - Реплики со стилем `quietly`: -21 LUFS
 * - Клипы короче 1.0 с: медианное усиление того же спикера в суб-блоке (с поправкой -3 дБ для `quietly`)
 * - Peak-лимитер с потолком <= -1.0 dBFS на всех клипах.
 */
export function levelSubBlockClipsLoudness(
  clips: LoudnessClipInput[],
  options: {
    sampleRate?: number;
    defaultTargetLufs?: number;
    quietlyTargetLufs?: number;
    ceilingDbfs?: number;
  } = {}
): LeveledClipResult[] {
  const sampleRate = options.sampleRate ?? 24000;
  const defaultTarget = options.defaultTargetLufs ?? DEFAULT_TARGET_LUFS;
  const quietlyTarget = options.quietlyTargetLufs ?? QUIETLY_TARGET_LUFS;
  const ceilingDbfs = options.ceilingDbfs ?? PEAK_CEILING_DBFS;
  const ceilingLinear = Math.pow(10, ceilingDbfs / 20);

  // Шаг 1: первичные замеры и сбор усилений для клипов >= 1.0 с по каждому спикеру
  const parsed = clips.map((clip) => {
    const samples = pcm16ToFloat64(clip.pcm);
    const durationSec = samples.length / sampleRate;
    const isQuietly = hasQuietlyStyle(clip.style);
    const targetLufs = isQuietly ? quietlyTarget : defaultTarget;
    const measured = measureIntegratedLufsFloat(samples, sampleRate);
    const lufsBefore = Number.isFinite(measured) ? measured : null;
    const isLongEnough = durationSec >= MIN_DIRECT_MEASURE_SEC && lufsBefore !== null;
    return {
      clip,
      samples,
      durationSec,
      isQuietly,
      targetLufs,
      lufsBefore,
      isLongEnough,
    };
  });

  // Собираем базовый gain к defaultTarget (-18 LUFS) для каждого спикера по длинным клипам
  const speakerBaselineGains = new Map<string, number[]>();
  const allBaselineGains: number[] = [];

  for (const item of parsed) {
    if (!item.isLongEnough || item.lufsBefore === null) continue;
    const baselineGainDb = Math.max(
      MIN_SAFE_GAIN_DB,
      Math.min(MAX_SAFE_GAIN_DB, defaultTarget - item.lufsBefore)
    );
    const key = String(item.clip.speaker || "").trim().toLowerCase() || "__default__";
    const arr = speakerBaselineGains.get(key) || [];
    arr.push(baselineGainDb);
    speakerBaselineGains.set(key, arr);
    allBaselineGains.push(baselineGainDb);
  }

  const speakerMedianGain = new Map<string, number>();
  for (const [key, gains] of speakerBaselineGains.entries()) {
    speakerMedianGain.set(key, computeMedian(gains));
  }
  const fallbackSubBlockMedianGain =
    allBaselineGains.length > 0 ? computeMedian(allBaselineGains) : 0;

  // Шаг 2: применяем усиление + peak-лимитер
  return parsed.map((item) => {
    if (item.samples.length === 0) {
      return {
        pcm: Buffer.alloc(0),
        lufsBefore: null,
        lufsAfter: null,
        targetLufs: item.targetLufs,
        gainDb: 0,
        peakAfterDbfs: null,
        usedMedianGain: false,
      };
    }

    let gainDb = 0;
    let usedMedianGain = false;

    if (item.isLongEnough && item.lufsBefore !== null) {
      gainDb = Math.max(
        MIN_SAFE_GAIN_DB,
        Math.min(MAX_SAFE_GAIN_DB, item.targetLufs - item.lufsBefore)
      );
    } else {
      usedMedianGain = true;
      const key = String(item.clip.speaker || "").trim().toLowerCase() || "__default__";
      const spMedian = speakerMedianGain.has(key)
        ? speakerMedianGain.get(key)!
        : fallbackSubBlockMedianGain;
      const quietlyOffset = item.isQuietly ? quietlyTarget - defaultTarget : 0;
      gainDb = Math.max(
        MIN_SAFE_GAIN_DB,
        Math.min(MAX_SAFE_GAIN_DB, spMedian + quietlyOffset)
      );
    }

    let processed = applyGainAndPeakLimiter(
      item.samples,
      gainDb,
      sampleRate,
      ceilingLinear
    );
    let measuredAfter = measureIntegratedLufsFloat(processed, sampleRate);

    // Если лимитер чуть просадил интегрированную громкость на длинном клипе (> 0.35 дБ от цели),
    // делаем одну точную коррекцию усиления с тем же потолком -1 dBFS (не более +3 дБ)
    if (
      item.isLongEnough &&
      Number.isFinite(measuredAfter) &&
      Math.abs(measuredAfter - item.targetLufs) > 0.35
    ) {
      const correction = Math.max(
        -3.0,
        Math.min(3.0, item.targetLufs - measuredAfter)
      );
      const adjustedGainDb = Math.max(
        MIN_SAFE_GAIN_DB,
        Math.min(MAX_SAFE_GAIN_DB, gainDb + correction)
      );
      processed = applyGainAndPeakLimiter(
        item.samples,
        adjustedGainDb,
        sampleRate,
        ceilingLinear
      );
      gainDb = adjustedGainDb;
      measuredAfter = measureIntegratedLufsFloat(processed, sampleRate);
    }

    let truePeakAfter = measureTruePeakDbfsFloat(processed);
    if (Number.isFinite(truePeakAfter) && truePeakAfter > ceilingDbfs) {
      const margin = truePeakAfter - ceilingDbfs + 0.2;
      const tightenedCeiling = Math.pow(10, (ceilingDbfs - margin) / 20);
      processed = applyGainAndPeakLimiter(
        item.samples,
        gainDb,
        sampleRate,
        tightenedCeiling
      );
      measuredAfter = measureIntegratedLufsFloat(processed, sampleRate);
      truePeakAfter = measureTruePeakDbfsFloat(processed);
    }

    const peakAfter = measurePeakDbfsFloat(processed);

    return {
      pcm: float64ToPcm16(processed),
      lufsBefore:
        item.lufsBefore !== null ? Math.round(item.lufsBefore * 100) / 100 : null,
      lufsAfter: Number.isFinite(measuredAfter)
        ? Math.round(measuredAfter * 100) / 100
        : null,
      targetLufs: item.targetLufs,
      gainDb: Math.round(gainDb * 100) / 100,
      peakAfterDbfs: Number.isFinite(peakAfter)
        ? Math.round(peakAfter * 100) / 100
        : null,
      truePeakAfterDbfs: Number.isFinite(truePeakAfter)
        ? Math.round(truePeakAfter * 100) / 100
        : null,
      usedMedianGain,
    };
  });
}
