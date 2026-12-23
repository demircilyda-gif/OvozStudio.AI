import type { DialogueTurn, VoiceProfile } from '../types/podcast';
import {
  AZIZ_VOICE_LOCK_M2,
  VERONIKA_VOICE_LOCK_F1,
} from '../data/voices';

export interface ReadyWavValidationResult {
  ok: boolean;
  errorRu?: string;
  sampleRate?: number;
  numChannels?: number;
  bitsPerSample?: number;
  audioFormat?: number;
  dataByteLength?: number;
  durationSec?: number;
  durationMismatchWarning?: string;
}

function readAscii(view: DataView, offset: number, len: number): string {
  let out = '';
  for (let i = 0; i < len && offset + i < view.byteLength; i++) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

/**
 * Validates a pre-rendered ready WAV master track for MP4 assembly without TTS.
 * Strictly requires 24 kHz mono 16-bit PCM WAV.
 * If `videoDurationSec > 0` and |wavDuration - videoDuration| > 0.5s, produces a clear warning with both durations.
 */
export function validateReadyMasterWav(
  bytes: Uint8Array,
  videoDurationSec?: number
): ReadyWavValidationResult {
  if (!bytes || bytes.byteLength < 44) {
    return {
      ok: false,
      errorRu: 'Файл слишком короткий или повреждён. Загрузите корректный WAV (24 кГц, mono, 16-bit).',
    };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') {
    return {
      ok: false,
      errorRu: 'Неподдерживаемый формат файла. Требуется WAV 24 кГц mono 16-bit PCM.',
    };
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let foundFmt = false;
  let foundData = false;
  let dataByteLength = 0;

  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const chunkId = readAscii(view, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkDataStart = offset + 8;

    if (chunkId === 'fmt ' && chunkDataStart + 16 <= bytes.byteLength) {
      audioFormat = view.getUint16(chunkDataStart, true);
      numChannels = view.getUint16(chunkDataStart + 2, true);
      sampleRate = view.getUint32(chunkDataStart + 4, true);
      bitsPerSample = view.getUint16(chunkDataStart + 14, true);
      foundFmt = true;
    } else if (chunkId === 'data') {
      dataByteLength = Math.min(chunkSize, Math.max(0, bytes.byteLength - chunkDataStart));
      foundData = true;
    }

    const nextOffset = chunkDataStart + chunkSize + (chunkSize % 2);
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  if (!foundFmt || !foundData || dataByteLength <= 0) {
    return {
      ok: false,
      errorRu: 'Не удалось прочитать структуру WAV (отсутствует fmt или data). Требуется WAV 24 кГц mono 16-bit.',
    };
  }

  if (audioFormat !== 1 || sampleRate !== 24000 || numChannels !== 1 || bitsPerSample !== 16) {
    const fmtLabel = audioFormat === 1 ? 'PCM' : `формат #${audioFormat}`;
    const chLabel = numChannels === 1 ? 'mono' : `${numChannels} ch`;
    return {
      ok: false,
      sampleRate,
      numChannels,
      bitsPerSample,
      audioFormat,
      errorRu: `Неподходящие параметры WAV: получено ${sampleRate} Гц, ${chLabel}, ${bitsPerSample}-bit (${fmtLabel}). Требуется строго WAV 24 кГц, mono, 16-bit PCM.`,
    };
  }

  const durationSec = Math.round((dataByteLength / (sampleRate * numChannels * (bitsPerSample / 8))) * 100) / 100;

  let durationMismatchWarning: string | undefined;
  if (typeof videoDurationSec === 'number' && Number.isFinite(videoDurationSec) && videoDurationSec > 0) {
    const diff = Math.abs(durationSec - videoDurationSec);
    if (diff > 0.5) {
      durationMismatchWarning = `Внимание: длина загруженного WAV (${durationSec.toFixed(2)} с) отличается от длины видео (${videoDurationSec.toFixed(2)} с) на ${diff.toFixed(2)} с (> 0,5 с).`;
    }
  }

  return {
    ok: true,
    sampleRate,
    numChannels,
    bitsPerSample,
    audioFormat,
    dataByteLength,
    durationSec,
    durationMismatchWarning,
  };
}

/**
 * Голоса для двух спикеров, найденных при разборе видео. Спикеры одного пола никогда не получают
 * один и тот же голос: второму подбирается голос того же пола с другой базовой моделью.
 * `prefer` возвращает привычный голос по умолчанию для пола (может вернуть undefined).
 */
export function assignDistinctSpeakerVoices<
  V extends { id: string; baseVoice?: string; gender?: string; category?: string }
>(params: {
  voices: V[];
  sp1Gender: 'male' | 'female';
  sp2Gender?: 'male' | 'female';
  prefer: (gender: 'male' | 'female') => V | undefined;
}): { voice1?: V; voice2?: V } {
  const { voices, sp1Gender, sp2Gender, prefer } = params;
  const voice1 = prefer(sp1Gender);
  if (!sp2Gender) return { voice1 };
  if (sp1Gender !== sp2Gender || !voice1) return { voice1, voice2: prefer(sp2Gender) };
  const candidates = voices.filter(
    (v) =>
      v.id !== voice1.id &&
      v.gender === sp2Gender &&
      v.category !== 'cartoon' &&
      !isPersistentVoiceId(v.id)
  );
  return {
    voice1,
    voice2: candidates.find((v) => v.baseVoice !== voice1.baseVoice) || candidates[0],
  };
}

export function isPersistentVoiceId(voiceId?: string | null): boolean {
  return /^voice_[a-z0-9_-]+$/i.test(String(voiceId || '').trim());
}

/**
 * Validates that two speakers in Voice Lock do not share the same voice ID and
 * that same-gender pairs have a distinct second persistent voice before any TTS call.
 */
export function validateVoiceLockSpeakerPair(speakers: Array<{
  speakerId: string;
  speakerName?: string;
  gender: 'male' | 'female';
  voiceId?: string | null;
}>): { ok: true } | { ok: false; errorRu: string } {
  if (speakers.length < 2) return { ok: true };
  const s1 = speakers[0];
  const s2 = speakers[1];
  const v1 = String(s1.voiceId || '').trim();
  const v2 = String(s2.voiceId || '').trim();

  if (s1.gender === s2.gender) {
    const genderLabel = s1.gender === 'female' ? 'женских' : 'мужских';
    if (!v1 || !v2 || v1 === v2 || !isPersistentVoiceId(v1) || !isPersistentVoiceId(v2)) {
      return {
        ok: false,
        errorRu: `Для двух ${genderLabel} ведущих нужен второй постоянный голос`,
      };
    }
  }

  if (v1 && v2 && v1 === v2) {
    return {
      ok: false,
      errorRu: `Для двух ведущих нужны два разных постоянных голоса (сейчас у обоих указан ${v1}).`,
    };
  }

  return { ok: true };
}

/**
 * Applies the Voice Lock toggle to HOST_1 / HOST_2 voice settings AND updates
 * voiceId, baseVoice, and voiceType on ALL turns of those speakers.
 * Never assigns the same voice to two speakers of the same gender.
 */
export function applyVoiceLockToggleToSpeakersAndTurns(params: {
  enabled: boolean;
  speaker1Gender: 'male' | 'female';
  speaker2Gender: 'male' | 'female';
  speaker1VoiceId: string;
  speaker2VoiceId: string;
  turns: DialogueTurn[];
}): {
  speaker1VoiceId: string;
  speaker2VoiceId: string;
  turns: DialogueTurn[];
  sameGenderErrorRu?: string;
} {
  const {
    enabled,
    speaker1Gender,
    speaker2Gender,
    speaker1VoiceId,
    speaker2VoiceId,
    turns,
  } = params;

  if (!enabled) {
    return { speaker1VoiceId, speaker2VoiceId, turns };
  }

  // Same-gender speakers: never put the same voice on both!
  if (speaker1Gender === speaker2Gender) {
    const genderLabel = speaker1Gender === 'female' ? 'женских' : 'мужских';
    const primaryPreset = speaker1Gender === 'female' ? VERONIKA_VOICE_LOCK_F1 : AZIZ_VOICE_LOCK_M2;
    const nextSp1VoiceId = isPersistentVoiceId(speaker1VoiceId) ? speaker1VoiceId : primaryPreset.id;
    // Keep speaker 2 distinct if it already has a different persistent voice, otherwise keep current non-identical value
    const sp2IsDistinctPersistent =
      isPersistentVoiceId(speaker2VoiceId) && speaker2VoiceId !== nextSp1VoiceId;
    const nextSp2VoiceId = sp2IsDistinctPersistent
      ? speaker2VoiceId
      : speaker2VoiceId === nextSp1VoiceId
        ? ''
        : speaker2VoiceId;

    const updatedTurns = turns.map((t) => {
      const spId = t.speakerId || 'HOST_1';
      if (spId === 'HOST_1') {
        return {
          ...t,
          voiceId: nextSp1VoiceId,
          baseVoice: primaryPreset.baseVoice,
          voiceType: 'prompted' as const,
        };
      }
      if (spId === 'HOST_2' && sp2IsDistinctPersistent) {
        return {
          ...t,
          voiceId: nextSp2VoiceId,
          baseVoice: primaryPreset.baseVoice,
          voiceType: 'prompted' as const,
        };
      }
      return t;
    });

    return {
      speaker1VoiceId: nextSp1VoiceId,
      speaker2VoiceId: nextSp2VoiceId,
      turns: updatedTurns,
      sameGenderErrorRu: sp2IsDistinctPersistent
        ? undefined
        : `Для двух ${genderLabel} ведущих нужен второй постоянный голос`,
    };
  }

  const sp1Preset = speaker1Gender === 'male' ? AZIZ_VOICE_LOCK_M2 : VERONIKA_VOICE_LOCK_F1;
  const sp2Preset = speaker2Gender === 'male' ? AZIZ_VOICE_LOCK_M2 : VERONIKA_VOICE_LOCK_F1;

  const updatedTurns = turns.map((t) => {
    const spId = t.speakerId || 'HOST_1';
    if (spId === 'HOST_1') {
      return {
        ...t,
        voiceId: sp1Preset.voiceId || sp1Preset.id,
        baseVoice: sp1Preset.baseVoice,
        voiceType: sp1Preset.voiceType || ('prompted' as const),
      };
    }
    if (spId === 'HOST_2') {
      return {
        ...t,
        voiceId: sp2Preset.voiceId || sp2Preset.id,
        baseVoice: sp2Preset.baseVoice,
        voiceType: sp2Preset.voiceType || ('prompted' as const),
      };
    }
    return t;
  });

  return {
    speaker1VoiceId: sp1Preset.id,
    speaker2VoiceId: sp2Preset.id,
    turns: updatedTurns,
  };
}

/**
 * Resolves speaker voices when importing a ready script.
 * When `voiceLockMode` is ON, keeps persistent Voice Lock M2/F1 voices and NEVER substitutes built-in voices.
 */
export function resolveVoicesForImportedScript(params: {
  voiceLockMode: boolean;
  sp1Gender?: 'male' | 'female';
  sp2Gender?: 'male' | 'female';
  currentSpeaker1VoiceId: string;
  currentSpeaker2VoiceId: string;
  turns: DialogueTurn[];
  pickBuiltInVoice: (gender: 'male' | 'female', excludeIds?: string[]) => VoiceProfile | undefined;
}): {
  speaker1VoiceId?: string;
  speaker2VoiceId?: string;
  speaker1VoiceLabel?: string;
  speaker2VoiceLabel?: string;
  turns: DialogueTurn[];
  sameGenderErrorRu?: string;
} {
  const {
    voiceLockMode,
    sp1Gender,
    sp2Gender,
    currentSpeaker1VoiceId,
    currentSpeaker2VoiceId,
    turns,
    pickBuiltInVoice,
  } = params;

  if (voiceLockMode && sp1Gender && sp2Gender) {
    const applied = applyVoiceLockToggleToSpeakersAndTurns({
      enabled: true,
      speaker1Gender: sp1Gender,
      speaker2Gender: sp2Gender,
      speaker1VoiceId: currentSpeaker1VoiceId,
      speaker2VoiceId: currentSpeaker2VoiceId,
      turns,
    });
    const labelFor = (vid: string) =>
      vid === AZIZ_VOICE_LOCK_M2.id
        ? AZIZ_VOICE_LOCK_M2.name
        : vid === VERONIKA_VOICE_LOCK_F1.id
          ? VERONIKA_VOICE_LOCK_F1.name
          : vid || undefined;
    return {
      speaker1VoiceId: applied.speaker1VoiceId || undefined,
      speaker2VoiceId: applied.speaker2VoiceId || undefined,
      speaker1VoiceLabel: labelFor(applied.speaker1VoiceId),
      speaker2VoiceLabel: labelFor(applied.speaker2VoiceId),
      turns: applied.turns,
      sameGenderErrorRu: applied.sameGenderErrorRu,
    };
  }

  if (voiceLockMode && sp1Gender && !sp2Gender) {
    const preset = sp1Gender === 'male' ? AZIZ_VOICE_LOCK_M2 : VERONIKA_VOICE_LOCK_F1;
    return {
      speaker1VoiceId: preset.id,
      speaker1VoiceLabel: preset.name,
      turns: turns.map((t) =>
        (t.speakerId || 'HOST_1') === 'HOST_1'
          ? { ...t, voiceId: preset.voiceId || preset.id, baseVoice: preset.baseVoice, voiceType: 'prompted' as const }
          : t
      ),
    };
  }

  // Standard (non-Voice-Lock) import: pick built-in voices matching declared gender
  const picked1 = sp1Gender ? pickBuiltInVoice(sp1Gender) : undefined;
  const picked2 = sp2Gender
    ? pickBuiltInVoice(sp2Gender, picked1 ? [picked1.id] : [])
    : undefined;

  const mappedTurns = turns.map((t) => {
    if (t.speakerId === 'HOST_1' && picked1) {
      return { ...t, voiceId: picked1.id, baseVoice: picked1.baseVoice, voiceType: 'prebuilt' as const };
    }
    if (t.speakerId === 'HOST_2' && picked2) {
      return { ...t, voiceId: picked2.id, baseVoice: picked2.baseVoice, voiceType: 'prebuilt' as const };
    }
    return t;
  });

  return {
    speaker1VoiceId: picked1?.id,
    speaker2VoiceId: picked2?.id,
    speaker1VoiceLabel: picked1?.name,
    speaker2VoiceLabel: picked2?.name,
    turns: mappedTurns,
  };
}

export const SHORT_TURN_THRESHOLD_SEC = 1.5;

/**
 * Counts Uzbek/Russian/Latin syllables (matching server countSyllables) for client-side
 * speaking pace & expansion syllable target calculations.
 */
export function countUzbekSyllablesClient(text: string): number {
  const clean = String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\[[^\]]+\]/g, ' ')
    .trim();
  if (!clean) return 0;
  const vowels = clean.match(/[aeiouyаеёиоуыэюяўқғҳAEIOUYАЕЁИОУЫЭЮЯЎ]/g);
  // Count true vowels only (excluding consonants қғҳ if matched accidentally — keep strictly vowels)
  const strictVowels = clean.match(/[aeiouyаеёиоуыэюяAEIOUYАЕЁИОУЫЭЮЯ]/g);
  return strictVowels ? strictVowels.length : vowels ? vowels.length : 0;
}

export interface ShortTurnInfo {
  windowSec: number;
  dubbedDurationSec: number;
  endedEarlierBySec: number;
  isShortTurn: boolean;
  turnPaceSyllablesPerSec: number;
  currentSyllables: number;
  targetAdditionalSyllables: number;
  targetTotalSyllables: number;
}

/**
 * Checks whether an Uzbek dubbed turn finishes noticeably earlier than its original Russian window
 * (`endedEarlierBySec >= 1.5s`). Also estimates how many syllables to add at this turn's pace.
 */
export function computeShortTurnInfo(turn: {
  startSec?: number;
  endSec?: number;
  dubbedDurationSec?: number;
  durationSeconds?: number;
  shiftedStartBySec?: number;
  text?: string;
}): ShortTurnInfo | null {
  const startSec = typeof turn.startSec === 'number' && Number.isFinite(turn.startSec) ? turn.startSec : null;
  const endSec = typeof turn.endSec === 'number' && Number.isFinite(turn.endSec) ? turn.endSec : null;
  const dubbedDurationSec =
    typeof turn.dubbedDurationSec === 'number' && Number.isFinite(turn.dubbedDurationSec) && turn.dubbedDurationSec > 0
      ? turn.dubbedDurationSec
      : typeof turn.durationSeconds === 'number' && Number.isFinite(turn.durationSeconds) && turn.durationSeconds > 0
        ? turn.durationSeconds
        : null;

  if (startSec === null || endSec === null || endSec <= startSec || dubbedDurationSec === null) {
    return null;
  }

  const windowSec = Math.round((endSec - startSec) * 100) / 100;
  const shiftSec =
    typeof turn.shiftedStartBySec === 'number' && Number.isFinite(turn.shiftedStartBySec)
      ? Math.max(0, turn.shiftedStartBySec)
      : 0;
  const endedEarlierBySec = Math.round((windowSec - (shiftSec + dubbedDurationSec)) * 100) / 100;
  const isShortTurn = endedEarlierBySec >= SHORT_TURN_THRESHOLD_SEC;

  const currentSyllables = Math.max(1, countUzbekSyllablesClient(turn.text || ''));
  const rawPace = currentSyllables / Math.max(0.4, dubbedDurationSec);
  const turnPaceSyllablesPerSec = Math.round(Math.max(2.5, Math.min(8.5, rawPace)) * 100) / 100;
  const targetAdditionalSyllables = isShortTurn
    ? Math.max(2, Math.round(endedEarlierBySec * turnPaceSyllablesPerSec))
    : 0;
  const targetTotalSyllables = currentSyllables + targetAdditionalSyllables;

  return {
    windowSec,
    dubbedDurationSec: Math.round(dubbedDurationSec * 100) / 100,
    endedEarlierBySec,
    isShortTurn,
    turnPaceSyllablesPerSec,
    currentSyllables,
    targetAdditionalSyllables,
    targetTotalSyllables,
  };
}

export interface MasterVideoDurationState {
  /** Authoritative duration read from the currently loaded video's metadata (0 if no video loaded). */
  uploadedVideoDurationSec: number;
  /** Effective project total duration shown in UI and passed to master stitcher. */
  totalVideoDurationSec: number;
}

function validPositiveSec(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
}

/**
 * Pure transition when a video's real metadata duration is obtained (browser onloadedmetadata or server ffprobe).
 * Always replaces uploadedVideoDurationSec with the loaded video's real metadata duration so master length matches the video.
 */
export function applyVideoMetadataDuration(
  _prev: MasterVideoDurationState,
  videoMetadataDurationSec: number
): MasterVideoDurationState {
  const dur = validPositiveSec(videoMetadataDurationSec);
  if (dur <= 0) return _prev;
  return {
    uploadedVideoDurationSec: dur,
    totalVideoDurationSec: dur,
  };
}

/**
 * Pure transition when a script is imported (before OR after video upload).
 * NEVER overwrites an already-loaded video's metadata duration with a shorter script end time (e.g. 512s vs 523s video).
 */
export function applyScriptImportDuration(
  prev: MasterVideoDurationState,
  scriptDurationSec: number
): MasterVideoDurationState {
  const loadedVideoDur = validPositiveSec(prev.uploadedVideoDurationSec);
  if (loadedVideoDur > 0) {
    return {
      uploadedVideoDurationSec: loadedVideoDur,
      totalVideoDurationSec: loadedVideoDur,
    };
  }
  const scriptDur = validPositiveSec(scriptDurationSec);
  return {
    uploadedVideoDurationSec: 0,
    totalVideoDurationSec: scriptDur > 0 ? scriptDur : validPositiveSec(prev.totalVideoDurationSec),
  };
}

/**
 * Resolves the exact target duration (in seconds) for browser-side master WAV stitching (`stitchDialogueTurnsClient`).
 * Priority:
 *   1. Loaded video's real metadata duration (`uploadedVideoDurationSec` or live `<video>.duration`) ALWAYS wins
 *      regardless of whether the user uploaded the video BEFORE or AFTER importing the script.
 *   2. Only when no video is loaded, falls back to max(totalVideoDurationSec, last turn endSec, last noSpeech endSec).
 */
export function resolveMasterVideoDurationSec(input: {
  uploadedVideoDurationSec?: number | null;
  liveVideoElementDurationSec?: number | null;
  totalVideoDurationSec?: number | null;
  turns?: Array<{ endSec?: number; endTime?: number }>;
  noSpeechIntervals?: Array<{ endSec?: number }>;
}): number {
  const liveVideoDur = validPositiveSec(input.liveVideoElementDurationSec);
  const storedVideoDur = validPositiveSec(input.uploadedVideoDurationSec);
  const videoMetaDur = liveVideoDur > 0 ? liveVideoDur : storedVideoDur;
  if (videoMetaDur > 0) {
    return videoMetaDur;
  }

  let maxFallback = validPositiveSec(input.totalVideoDurationSec);
  for (const t of input.turns || []) {
    maxFallback = Math.max(maxFallback, validPositiveSec(t.endSec), validPositiveSec(t.endTime));
  }
  for (const n of input.noSpeechIntervals || []) {
    maxFallback = Math.max(maxFallback, validPositiveSec(n.endSec));
  }
  return maxFallback;
}


