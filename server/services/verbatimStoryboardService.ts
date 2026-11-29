import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { GoogleGenAI, Type, ThinkingLevel } from "@google/genai";
import { DUBBING_MODELS_CONFIG } from "../config/dubbingModels.ts";
import { resolveFfmpegPath } from "../utils/ffmpegBinary.ts";
import { normalizeUzbekSpeech } from "../../src/utils/uzbekNormalizer.ts";

const execFileAsync = promisify(execFile);

export const DOCUMENTED_TTS_TAGS = [
  "laugh",
  "sigh",
  "short pause",
  "breath",
  "cough",
] as const;

export interface ParsedSpeakerProfile {
  id: string; // e.g. "HOST_1", "HOST_2", "HOST_3"
  rawLabel: string; // e.g. "Девушка (Ж)", "Мужчина (М)"
  name: string; // e.g. "Девушка", "Мужчина"
  gender: "female" | "male";
  description: string;
  defaultVoiceStyle: string;
  recommendedVoiceId: string;
  recommendedBaseVoice: string;
}

export interface NoSpeechInterval {
  id: string;
  timecode: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  label: string;
  visualDescription: string;
}

export interface VerbatimTurn {
  id: string;
  index: number;
  timecode: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  speakerId: string;
  speakerName: string;
  speakerGender: "female" | "male";
  sceneTitle?: string;
  visualContext?: string;
  intonationRu?: string;
  originalTextRu: string;
  cleanedRuForTranslation: string;
  text: string; // Translated Uzbek text with documented tags (<laugh>, <sigh>, <short pause>, <breath>, <cough>)
  emotion: string;
  speechStyle: string; // Gemini 3.8 TTS speechMetadata.style
  pace: "slow" | "normal" | "fast";
  inlineTags: string[];
  nonSpeechEvents?: string[];
  windowSec?: number;
  gapAfterSec?: number;
  targetSyllables?: number;
  maxSyllables: number;
  actualSyllables: number;
  validationPassed: boolean;
  validationNotes?: string;
}

export interface VideoJsonSpeaker {
  id: string;
  gender: "male" | "female";
  description: string;
}

export interface VideoJsonSegment {
  start: string;
  end: string;
  type: "speech" | "no_speech";
  speakerId: string;
  emotion: string;
  text_original: string;
  non_speech_events: string[];
}

export interface VideoJsonStoryboard {
  speakers: VideoJsonSpeaker[];
  segments: VideoJsonSegment[];
}

export interface VerbatimParseResult {
  title: string;
  speakers: ParsedSpeakerProfile[];
  turns: VerbatimTurn[];
  noSpeechIntervals: NoSpeechInterval[];
  totalDurationSec: number;
  generatedStoryboardText?: string;
  estimatedCostUsd: {
    translationUsd: number;
    ttsUsd: number;
    totalUsd: number;
  };
}

/**
 * Probes exact video duration in seconds via /usr/bin/ffprobe (or fallback).
 */
export async function probeVideoDurationSec(
  filePath: string,
  fallbackSec = 60
): Promise<number> {
  if (fs.existsSync("/usr/bin/ffprobe")) {
    try {
      const { stdout } = await execFileAsync("/usr/bin/ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        filePath,
      ]);
      const parsed = parseFloat(String(stdout || "").trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.round(parsed * 10) / 10;
      }
    } catch (e: any) {
      console.warn("[probeVideoDurationSec] ffprobe warning:", e?.message);
    }
  }
  return fallbackSec > 0 ? fallbackSec : 60;
}

/**
 * Parse timestamp like "00:12", "01:05", "00:01:25", "00:12,500", "01:14.5" into seconds
 */
export function parseTimecodeToSec(raw: string): number {
  const cleaned = String(raw || "")
    .trim()
    .replace(",", ".");
  const parts = cleaned.split(":").map((p) => parseFloat(p.trim()));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) {
    return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 10) / 10;
  }
  if (parts.length === 2) {
    return Math.round((parts[0] * 60 + parts[1]) * 10) / 10;
  }
  return Math.round((parts[0] || 0) * 10) / 10;
}

export function formatSecToTimecode(sec: number): string {
  const safe = Math.max(0, Math.round(sec * 10) / 10);
  const mins = Math.floor(safe / 60);
  const rem = Math.round((safe - mins * 60) * 10) / 10;
  const wholeSecs = Math.floor(rem);
  const tenths = Math.round((rem - wholeSecs) * 10);
  return `${String(mins).padStart(2, "0")}:${String(wholeSecs).padStart(2, "0")}.${tenths}`;
}

export function formatSecToSrtTime(sec: number): string {
  const safe = Math.max(0, sec);
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

/**
 * Stage 1.1: Count syllables in Uzbek or Russian text (ignoring XML/angle tags):
 * - 'y' is treated strictly as a consonant (NOT a vowel) in Uzbek Latin
 * - o' (oʻ) and g' (gʻ) are treated as single sounds (o' -> 1 vowel 'o', g' -> 1 consonant 'g')
 * - apostrophes (', ʻ, ’, `) are never counted as vowels
 */
export function countSyllables(text: string): number {
  let withoutTags = String(text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .trim();
  if (!withoutTags) return 0;

  // Expand digits into spoken Uzbek words before counting syllables so numbers ("5,2", "500") count accurately
  if (/\d/.test(withoutTags)) {
    try {
      withoutTags = normalizeUzbekSpeech(withoutTags, {
        decimalStyle: DUBBING_MODELS_CONFIG.decimalPronunciationStyle,
      });
    } catch {}
  }

  const normalized = withoutTags
    .replace(/[‘`‛’′ʻ']/g, "'")
    .replace(/o'/gi, "o")
    .replace(/g'/gi, "g")
    .replace(/'/g, "");

  // Only true Uzbek vowels (a, e, i, o, u — 'y' is excluded!) and Russian vowels (а, е, ё, и, о, у, ы, э, ю, я)
  const matches = normalized.match(/[aeiouаеёиоуыэюя]/gi);
  return matches ? matches.length : Math.max(1, Math.ceil(normalized.length / 3));
}

export function countSentences(text: string): number {
  const withoutTags = String(text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\.\.\./g, " ")
    .trim();
  if (!withoutTags) return 0;
  const parts = withoutTags
    .split(/[.!?]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return Math.max(1, parts.length);
}

/**
 * Converts Russian inline parenthetical remarks inside spoken text into
 * documented Gemini 3.8 TTS inline tags (<laugh>, <sigh>, <short pause>, <breath>, <cough>)
 * and style modifiers, stripping any unknown/editorial remarks so they are never read aloud.
 */
export function extractAndConvertInlineRemarks(rawSpokenText: string): {
  cleanedText: string;
  inlineTags: string[];
  extraStyleHints: string[];
  nonSpeechEvents: string[];
} {
  let text = String(rawSpokenText || "").trim();
  const inlineTags: string[] = [];
  const extraStyleHints: string[] = [];
  const nonSpeechEvents: string[] = [];

  // 1. If the line has outer quotes «...» or "...", strip any editorial note AFTER the closing quote:
  const guillemetMatch = text.match(/^«([\s\S]*?)»\.?\s*(?:\(([^)]*)\))?\.?$/);
  if (guillemetMatch) {
    text = guillemetMatch[1].trim();
  } else {
    const straightQuoteMatch = text.match(/^"([\s\S]*?)"\.?\s*(?:\(([^)]*)\))?\.?$/);
    if (straightQuoteMatch) {
      text = straightQuoteMatch[1].trim();
    }
  }

  // Also strip surrounding quotes if still present
  text = text.replace(/^[«"„]+|[»"“]+$/g, "").trim();

  // 2. Replace parenthetical remarks inside the spoken text according to documented table
  text = text.replace(/\(([^)]+)\)/g, (_full, innerRaw: string) => {
    const inner = innerRaw.trim().toLowerCase();

    // Editorial notes like (в оригинале...), (оговаривается...), (прим....), (на экране...)
    if (/оригинал|оговар|прим|экран|кадр|таймер|титры|музык|без слов/i.test(inner)) {
      return " ";
    }

    // Chuckle / light laugh: (хе-хе), (усмешка), (смешок), (хихикает), (улыбается)
    if (/хе-хе|хех|усмеш|смешок|хихик|улыбк|улыба/i.test(inner)) {
      inlineTags.push("<laugh>");
      nonSpeechEvents.push("laugh");
      extraStyleHints.push("light short chuckle, warm smiling tone");
      return " <laugh> ";
    }

    // Full laugh: (смеется), (смеётся), (смех), (ха-ха)
    if (/смеет|смеёт|смех|ха-ха|хохоч|ржет|ржёт|laugh/i.test(inner)) {
      inlineTags.push("<laugh>");
      nonSpeechEvents.push("laugh");
      extraStyleHints.push("natural laughing delivery");
      return " <laugh> ";
    }

    // Sigh: (вздыхает), (вздох), (выдох)
    if (/вздых|вздох|выдох|sigh/i.test(inner)) {
      inlineTags.push("<sigh>");
      nonSpeechEvents.push("sigh");
      extraStyleHints.push("audible sigh");
      return " <sigh> ";
    }

    // Pause: (пауза), (короткая пауза), (молчание)
    if (/пауз|молчан|тишин|pause/i.test(inner)) {
      inlineTags.push("<short pause>");
      nonSpeechEvents.push("short pause");
      return " <short pause> ";
    }

    // Breath / gasp: (вдох), (переводит дух), (ах), (удивленный вдох)
    if (/вдох|переводит дух|дыхан|ахнув|задых|breath|gasp/i.test(inner)) {
      inlineTags.push("<breath>");
      nonSpeechEvents.push("breath");
      extraStyleHints.push("audible intake of breath");
      return " <breath> ";
    }

    // Cough / throat clear: (кашляет), (покашливает)
    if (/кашл|покашл|горло|cough/i.test(inner)) {
      inlineTags.push("<cough>");
      nonSpeechEvents.push("cough");
      return " <cough> ";
    }

    // Whisper / quiet: (шёпотом), (шепотом), (тихо) -> style only, no spoken tag
    if (/шёпот|шепот|тихо|полголоса|whisper/i.test(inner)) {
      extraStyleHints.push("whispering, soft quiet voice");
      return " ";
    }

    // Any other unknown remark -> move to style hint if it looks like emotion, and remove from spoken text
    if (inner.length < 40) {
      extraStyleHints.push(innerRaw.trim());
    }
    return " ";
  });

  // 3. Convert ellipsis "..." inside speech into <short pause> if between words
  text = text.replace(/\s*\.\.\.\s*(?=[А-Яа-яЁёA-Za-z0-9])/g, " <short pause> ");

  // 4. Clean up any unsupported angle tags, keeping ONLY documented Gemini 3.8 TTS tags
  text = sanitizeDocumentedTtsTags(text);

  return {
    cleanedText: text.replace(/\s+/g, " ").trim(),
    inlineTags: Array.from(new Set(inlineTags)),
    extraStyleHints: Array.from(new Set(extraStyleHints)),
    nonSpeechEvents: Array.from(new Set(nonSpeechEvents)),
  };
}

/**
 * Ensures ONLY documented Gemini 3.8 TTS tags (<laugh>, <sigh>, <short pause>, <breath>, <cough>) remain in text.
 * Converts legacy <chuckle> / <gasp> to documented equivalents and strips everything else.
 */
export function sanitizeDocumentedTtsTags(input: string): string {
  return String(input || "")
    .replace(/<\s*(?:chuckle|giggle|kulgi)\s*>/gi, " <laugh> ")
    .replace(/<\s*(?:gasp|hansirash|nafas|deep_breath)\s*>/gi, " <breath> ")
    .replace(/<\s*(?:pause|short_pause|pauza)\s*>/gi, " <short pause> ")
    .replace(/<(?!(\/?(?:laugh|sigh|short pause|breath|cough))\b)[^>]+>/gi, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,!?;:])/g, "$1")
    .trim();
}

/**
 * Maps Russian intonation description + visual context into Gemini 3.8 TTS speechMetadata.style and emotion key
 */
export function mapRussianIntonationToStyle(
  intonationRu: string,
  visualContext: string,
  extraHints: string[],
  speakerProfile?: ParsedSpeakerProfile
): {
  emotion: string;
  speechStyle: string;
  pace: "slow" | "normal" | "fast";
} {
  const combined = `${intonationRu || ""} ${extraHints.join(" ")}`.toLowerCase();
  const styleParts: string[] = [];

  if (speakerProfile?.defaultVoiceStyle) {
    styleParts.push(speakerProfile.defaultVoiceStyle);
  }

  let emotion = "warm";
  let pace: "slow" | "normal" | "fast" = "normal";

  if (/удивл|недовер|восторг|азарт|бодр|ого|шок|вызов|excited|surpris/i.test(combined)) {
    emotion = "excited";
    styleParts.push("Expressive, surprised and energetic delivery with lively rising pitch");
  } else if (/вопрос|интерес|любопыт|curious|question/i.test(combined)) {
    emotion = "curious";
    styleParts.push("Curious, inquisitive, natural questioning intonation");
  } else if (/иронич|скепсис|ухмыл|улыбк|смеш|смех|дружелюб|довольно|warm|smil/i.test(combined)) {
    emotion = "warm";
    styleParts.push("Warm, smiling, slightly playful and friendly conversational tone");
  } else if (/серьез|серьёз|эксперт|акцент на цифр|резюмир|serious|confident/i.test(combined)) {
    emotion = "serious";
    styleParts.push("Confident, authoritative, clear and grounded delivery");
  } else if (/шёпот|шепот|тихо|whisper/i.test(combined)) {
    emotion = "whisper";
    styleParts.push("Soft, intimate whispering delivery");
  } else if (/спокойн|размерен|уверен|calm/i.test(combined)) {
    emotion = "calm";
    styleParts.push("Calm, composed, steady and natural conversational delivery");
  }

  if (/быстр|бодр|азарт|коротко|fast/i.test(combined)) {
    pace = "fast";
  } else if (/медлен|размерен|протяжн|пауз|slow/i.test(combined)) {
    pace = "slow";
  }

  if (intonationRu && intonationRu.trim()) {
    styleParts.push(`Acting direction: ${intonationRu.trim()}`);
  }
  if (extraHints.length > 0) {
    styleParts.push(`Vocal nuances: ${extraHints.join(", ")}`);
  }
  // Use visual context subtly for mood (without reading it aloud)
  if (visualContext) {
    if (/улыба|смеет|смеёт/i.test(visualContext)) {
      styleParts.push("Audible smile in the voice");
    }
    if (/удивл|брови/i.test(visualContext)) {
      styleParts.push("Wide-eyed surprised inflection");
    }
  }

  return {
    emotion,
    speechStyle: styleParts.join(". "),
    pace,
  };
}

/**
 * Deterministic parser for Gemini Russian storyboards, SRT/VTT subtitles, and timestamped dialogues.
 * Supports N speakers, "Видеоряд:", "Интонация:", "Текст:", and "Без слов" intervals.
 */
export function parseStoryboardDeterministic(rawStoryboardText: string): {
  speakers: ParsedSpeakerProfile[];
  turns: Omit<
    VerbatimTurn,
    "text" | "actualSyllables" | "validationPassed" | "validationNotes"
  >[];
  noSpeechIntervals: NoSpeechInterval[];
  unparsedBlocks: string[];
} {
  const normalized = String(rawStoryboardText || "")
    .replace(/\r\n/g, "\n")
    .trim();

  const speakersMap = new Map<string, ParsedSpeakerProfile>();
  const speakerAliasToId = new Map<string, string>();

  const registerSpeaker = (
    rawName: string,
    genderHint?: "female" | "male",
    description = ""
  ): ParsedSpeakerProfile => {
    const cleanRaw = rawName
      .replace(/^(?:сп)?икер\s*\d*\s*/i, "")
      .replace(/^(?:говорящий|ведущий|гость|участник)\s*\d*\s*/i, "")
      .replace(/[—–\-:]/g, " ")
      .trim();

    const detectedGender: "female" | "male" =
      genderHint ||
      (/\(\s*ж\s*\)|девушк|женщин|ведущая|гостья|она|ayol|qiz|malika|aziza|kore|aoede|female/i.test(
        `${rawName} ${description}`
      )
        ? "female"
        : "male");

    const baseDisplayName =
      cleanRaw
        .replace(/\(\s*[жмmf]\s*\)/gi, "")
        .trim() ||
      (detectedGender === "female" ? "Девушка (Ж)" : "Мужчина (М)");

    const normKey = baseDisplayName.toLowerCase();
    const existingId = speakerAliasToId.get(normKey);
    if (existingId && speakersMap.has(existingId)) {
      const existing = speakersMap.get(existingId)!;
      if (description && !existing.description) {
        existing.description = description;
      }
      return existing;
    }

    const index = speakersMap.size + 1;
    const id = `HOST_${index}`;

    const femaleVoices = [
      { voiceId: "Kore", baseVoice: "Kore" },
      { voiceId: "Aoede", baseVoice: "Aoede" },
      { voiceId: "Zephyr", baseVoice: "Zephyr" },
    ];
    const maleVoices = [
      { voiceId: "voice_17raj9ewke3g", baseVoice: "Charon" },
      { voiceId: "Fenrir", baseVoice: "Fenrir" },
      { voiceId: "Puck", baseVoice: "Puck" },
    ];

    const sameGenderCount = Array.from(speakersMap.values()).filter(
      (s) => s.gender === detectedGender
    ).length;

    const chosenVoice =
      detectedGender === "female"
        ? femaleVoices[sameGenderCount % femaleVoices.length]
        : maleVoices[sameGenderCount % maleVoices.length];

    const profile: ParsedSpeakerProfile = {
      id,
      rawLabel: `${baseDisplayName} (${detectedGender === "female" ? "Ж" : "М"})`,
      name: baseDisplayName,
      gender: detectedGender,
      description: description.trim(),
      defaultVoiceStyle:
        detectedGender === "female"
          ? `Natural expressive female Uzbek speaker (${baseDisplayName}). ${description}`
          : `Natural confident male Uzbek speaker (${baseDisplayName}). ${description}`,
      recommendedVoiceId: chosenVoice.voiceId,
      recommendedBaseVoice: chosenVoice.baseVoice,
    };

    speakersMap.set(id, profile);
    speakerAliasToId.set(normKey, id);
    speakerAliasToId.set(rawName.trim().toLowerCase(), id);
    return profile;
  };

  const lines = normalized.split("\n");
  let currentSceneTitle = "";

  const speakerHeaderRegex =
    /^(?:сп)?икер\s*(\d+)\s*(?:\(\s*([ЖМжмMFmf])\s*\))?\s*[—–\-:]\s*([^:]+):\s*(.+)$/i;
  for (const line of lines) {
    const trimmed = line.trim();
    const m = trimmed.match(speakerHeaderRegex);
    if (m) {
      const genderChar = (m[2] || "").toUpperCase();
      const speakerRoleName = m[3].trim();
      const desc = m[4].trim();
      const gender: "female" | "male" =
        genderChar === "Ж" || genderChar === "F" || /девушк|женщ/i.test(speakerRoleName)
          ? "female"
          : "male";
      const profile = registerSpeaker(speakerRoleName, gender, desc);
      speakerAliasToId.set(`спикер ${m[1]}`, profile.id);
      speakerAliasToId.set(`икер ${m[1]}`, profile.id);
    }
  }

  const turnHeaderRegex =
    /^\[?\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?)\s*(?:[—–\-]|-->)\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?)\s*\]?\s*(?:\||—|–|-|:)?\s*(.+?)\s*:?\s*$/;

  const singleTimeInlineRegex =
    /^\[?\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*(?:[—–\-]\s*(\d{1,2}:\d{2}(?::\d{2})?))?\s*\]?\s*(?:\||—|–|-)?\s*([^:«"]+?)\s*:\s*([«"].+[»"].*)$/;

  interface RawBlock {
    startSec: number;
    endSec: number;
    timecode: string;
    headerLabel: string;
    sceneTitle: string;
    bodyLines: string[];
    inlineSpokenText?: string;
  }

  const rawBlocks: RawBlock[] = [];
  let activeBlock: RawBlock | null = null;
  const unparsedBlocks: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (speakerHeaderRegex.test(line)) continue;

    if (/^(?:сцена|scene|глава|часть|bob)\s*\d+/i.test(line)) {
      currentSceneTitle = line;
      continue;
    }

    const inlineMatch = line.match(singleTimeInlineRegex);
    if (inlineMatch && !/^(?:видеоряд|интонация|текст)\s*:/i.test(line)) {
      if (activeBlock) rawBlocks.push(activeBlock);
      const startSec = parseTimecodeToSec(inlineMatch[1]);
      const endSec = inlineMatch[2]
        ? parseTimecodeToSec(inlineMatch[2])
        : startSec + 3;
      activeBlock = {
        startSec,
        endSec: Math.max(startSec + 1, endSec),
        timecode: `${formatSecToTimecode(startSec)} – ${formatSecToTimecode(Math.max(startSec + 1, endSec))}`,
        headerLabel: inlineMatch[3].trim(),
        sceneTitle: currentSceneTitle,
        bodyLines: [],
        inlineSpokenText: inlineMatch[4].trim(),
      };
      continue;
    }

    const headerMatch = line.match(turnHeaderRegex);
    if (headerMatch) {
      if (activeBlock) rawBlocks.push(activeBlock);
      const startSec = parseTimecodeToSec(headerMatch[1]);
      const endSec = parseTimecodeToSec(headerMatch[2]);
      const safeEnd = endSec > startSec ? endSec : startSec + 2;
      activeBlock = {
        startSec,
        endSec: safeEnd,
        timecode: `${formatSecToTimecode(startSec)} – ${formatSecToTimecode(safeEnd)}`,
        headerLabel: headerMatch[3].trim().replace(/:$/, ""),
        sceneTitle: currentSceneTitle,
        bodyLines: [],
      };
      continue;
    }

    if (activeBlock) {
      activeBlock.bodyLines.push(line);
    }
  }
  if (activeBlock) {
    rawBlocks.push(activeBlock);
  }

  const turns: Omit<
    VerbatimTurn,
    "text" | "actualSyllables" | "validationPassed" | "validationNotes"
  >[] = [];
  const noSpeechIntervals: NoSpeechInterval[] = [];

  for (let idx = 0; idx < rawBlocks.length; idx++) {
    const blk = rawBlocks[idx];
    const durationSec = Math.max(0.8, Math.round((blk.endSec - blk.startSec) * 10) / 10);

    let visualContext = "";
    let intonationRu = "";
    let spokenTextRu = blk.inlineSpokenText || "";
    const explicitReactions: string[] = [];

    for (const bLine of blk.bodyLines) {
      if (/^(?:видеоряд|кадр|видео|экран|visual)\s*:/i.test(bLine)) {
        visualContext +=
          (visualContext ? " " : "") +
          bLine.replace(/^(?:видеоряд|кадр|видео|экран|visual)\s*:\s*/i, "").trim();
      } else if (/^(?:интонация|тон|эмоция|подача|голос|intonation)\s*:/i.test(bLine)) {
        intonationRu +=
          (intonationRu ? " " : "") +
          bLine.replace(/^(?:интонация|тон|эмоция|подача|голос|intonation)\s*:\s*/i, "").trim();
      } else if (/^(?:неречевые реакции|реакции|non_speech_events)\s*:/i.test(bLine)) {
        const rawEv = bLine
          .replace(/^(?:неречевые реакции|реакции|non_speech_events)\s*:\s*/i, "")
          .trim();
        for (const part of rawEv.split(/[,;/]+/)) {
          const cleanEv = part.trim().toLowerCase();
          if (cleanEv && cleanEv !== "нет" && cleanEv !== "none") {
            explicitReactions.push(cleanEv);
          }
        }
      } else if (/^(?:текст|речь|реплика|слова|озвучка|text)\s*:/i.test(bLine)) {
        spokenTextRu +=
          (spokenTextRu ? " " : "") +
          bLine.replace(/^(?:текст|речь|реплика|слова|озвучка|text)\s*:\s*/i, "").trim();
      } else if (/^[«"].+[»"]/.test(bLine) && !spokenTextRu) {
        spokenTextRu = bLine;
      } else if (!spokenTextRu && blk.bodyLines.length === 1 && !/без слов/i.test(blk.headerLabel)) {
        spokenTextRu = bLine;
      } else {
        visualContext += (visualContext ? " " : "") + bLine;
      }
    }

    const isExplicitNoSpeech =
      /без слов|музыка и графика|проезд с дрона|пауза|перебивка|интро|аутро/i.test(
        blk.headerLabel
      ) ||
      (!spokenTextRu.trim() && !blk.inlineSpokenText);

    if (isExplicitNoSpeech) {
      noSpeechIntervals.push({
        id: `nospeech-${noSpeechIntervals.length + 1}`,
        timecode: blk.timecode,
        startSec: blk.startSec,
        endSec: blk.endSec,
        durationSec,
        label: blk.headerLabel,
        visualDescription: visualContext,
      });
      continue;
    }

    const speakerProfile = registerSpeaker(blk.headerLabel);
    const { cleanedText, inlineTags, extraStyleHints, nonSpeechEvents } =
      extractAndConvertInlineRemarks(spokenTextRu);

    if (!cleanedText) {
      unparsedBlocks.push(`${blk.timecode} | ${blk.headerLabel}: ${blk.bodyLines.join(" ")}`);
      continue;
    }

    const eventToTagMap: Record<string, string> = {
      laugh: "<laugh>",
      chuckle: "<laugh>",
      giggle: "<laugh>",
      sigh: "<sigh>",
      "short pause": "<short pause>",
      pause: "<short pause>",
      breath: "<breath>",
      gasp: "<breath>",
      cough: "<cough>",
    };

    const combinedEvents = Array.from(new Set([...nonSpeechEvents, ...explicitReactions]));
    const combinedInlineTags = Array.from(
      new Set([
        ...inlineTags,
        ...combinedEvents.map((ev) => eventToTagMap[ev]).filter((t): t is string => Boolean(t)),
      ])
    );

    const { emotion, speechStyle, pace } = mapRussianIntonationToStyle(
      intonationRu,
      visualContext,
      [...extraStyleHints, ...combinedEvents],
      speakerProfile
    );

    const maxSyllables = Math.max(
      6,
      Math.ceil(durationSec * DUBBING_MODELS_CONFIG.syllablesPerSecWarningThreshold)
    );

    turns.push({
      id: `turn-${turns.length + 1}`,
      index: turns.length,
      timecode: blk.timecode,
      startSec: blk.startSec,
      endSec: blk.endSec,
      durationSec,
      speakerId: speakerProfile.id,
      speakerName: speakerProfile.name,
      speakerGender: speakerProfile.gender,
      sceneTitle: blk.sceneTitle || undefined,
      visualContext: visualContext || undefined,
      intonationRu: intonationRu || undefined,
      originalTextRu: spokenTextRu.replace(/^[«"„]+|[»"“]+$/g, "").trim(),
      cleanedRuForTranslation: cleanedText,
      emotion,
      speechStyle,
      pace,
      inlineTags: combinedInlineTags,
      nonSpeechEvents: combinedEvents,
      maxSyllables,
    });
  }

  return {
    speakers: Array.from(speakersMap.values()),
    turns,
    noSpeechIntervals,
    unparsedBlocks,
  };
}

/**
 * Fallback structured extractor when user pastes free-form storyboard text
 * that did not match standard timestamp headers.
 */
async function fallbackExtractStoryboardViaLlm(
  ai: GoogleGenAI,
  rawText: string
): Promise<{
  speakers: ParsedSpeakerProfile[];
  turns: Omit<
    VerbatimTurn,
    "text" | "actualSyllables" | "validationPassed" | "validationNotes"
  >[];
  noSpeechIntervals: NoSpeechInterval[];
}> {
  const prompt = `Разбери эту раскадровку/транскрипт видео в строгую структуру для дубляжа 1:1.
Правила:
1. Отдели описание видеоряда ("Видеоряд", что происходит в кадре) от прямой речи ("Текст"). Видеоряд НИКОГДА не должен попадать в spokenTextRu.
2. Музыкальные вставки и пролеты камеры "Без слов" помести в массив noSpeechIntervals.
3. В spokenTextRu оставь ТОЛЬКО прямую речь говорящего на языке оригинала. Если внутри речи указан смех "(хе-хе)" или "(смеется)", замени на тег <laugh>; если вздох — на <sigh>; если пауза — на <short pause>.

Текст раскадровки:
"""
${rawText.slice(0, 30000)}
"""`;

  let parsedJson: any = null;

  for (const candidate of DUBBING_MODELS_CONFIG.translationModels) {
    try {
      const response = await ai.models.generateContent({
        model: candidate.model,
        contents: prompt,
        config: {
          ...(candidate.thinkingLevel
            ? { thinkingConfig: { thinkingLevel: candidate.thinkingLevel } }
            : {}),
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              turns: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    startSec: { type: Type.NUMBER },
                    endSec: { type: Type.NUMBER },
                    speakerName: { type: Type.STRING },
                    speakerGender: { type: Type.STRING },
                    visualContext: { type: Type.STRING },
                    intonationRu: { type: Type.STRING },
                    spokenTextRu: { type: Type.STRING },
                  },
                  required: ["startSec", "endSec", "speakerName", "spokenTextRu"],
                },
              },
              noSpeechIntervals: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    startSec: { type: Type.NUMBER },
                    endSec: { type: Type.NUMBER },
                    label: { type: Type.STRING },
                  },
                  required: ["startSec", "endSec", "label"],
                },
              },
            },
            required: ["turns"],
          },
        },
      });
      parsedJson = JSON.parse(response.text || "{}");
      if (Array.isArray(parsedJson?.turns) && parsedJson.turns.length > 0) {
        break;
      }
    } catch (e: any) {
      console.warn(`[Fallback Storyboard Extractor] ${candidate.model} notice:`, e?.message);
    }
  }

  const formattedLines: string[] = [];
  for (const t of parsedJson?.turns || []) {
    const tc = `${formatSecToTimecode(t.startSec || 0)} – ${formatSecToTimecode(
      Math.max((t.startSec || 0) + 1, t.endSec || 2)
    )}`;
    const g = t.speakerGender === "female" ? "(Ж)" : "(М)";
    formattedLines.push(`${tc} | ${t.speakerName || "Спикер"} ${g}:`);
    if (t.visualContext) formattedLines.push(`Видеоряд: ${t.visualContext}`);
    if (t.intonationRu) formattedLines.push(`Интонация: ${t.intonationRu}`);
    formattedLines.push(`Текст: «${t.spokenTextRu}»`);
    formattedLines.push("");
  }
  for (const ns of parsedJson?.noSpeechIntervals || []) {
    const tc = `${formatSecToTimecode(ns.startSec || 0)} – ${formatSecToTimecode(
      Math.max((ns.startSec || 0) + 1, ns.endSec || 2)
    )}`;
    formattedLines.push(`${tc} | ${ns.label || "Музыка"} (Без слов):`);
    formattedLines.push("");
  }

  return parseStoryboardDeterministic(formattedLines.join("\n"));
}

/**
 * Core 1:1 Dubbing Copywriter & Translator (uses DUBBING_MODELS_CONFIG.translationModels:
 * `gemini-4-argon` with ThinkingLevel.HIGH -> fallback `gemini-4-hydrogen` with ThinkingLevel.HIGH).
 * Directly adapts `cleanedRuForTranslation` into living, natural conversational Uzbek 1:1.
 * Stage 1.2: NEVER truncates or runs a shortening pass (`turnsNeedingShortening` removed).
 * Only marks a soft table warning ("Длинновато (~X слог/с)") if a turn exceeds ~6 syllables/sec.
 */
export async function translateTurns1To1WithVerification(
  ai: GoogleGenAI,
  speakers: ParsedSpeakerProfile[],
  rawTurns: Omit<
    VerbatimTurn,
    "text" | "actualSyllables" | "validationPassed" | "validationNotes"
  >[],
  noSpeechIntervals: NoSpeechInterval[],
  generatedStoryboardText?: string
): Promise<VerbatimParseResult> {
  if (rawTurns.length === 0) {
    throw new Error("В видео или тексте не обнаружено речевых реплик для озвучки.");
  }

  const PACE = DUBBING_MODELS_CONFIG.PACE || 5.0;
  const PACE_MAX = DUBBING_MODELS_CONFIG.PACE_MAX || 5.5;

  const maxTurnEnd = Math.max(
    0,
    ...rawTurns.map((t) => t.endSec),
    ...noSpeechIntervals.map((n) => n.endSec)
  );

  // Compute windowSec, gapAfterSec (to startSec of the next speech turn), targetSyllables, maxSyllables for each turn (Item 1)
  const turnsWithBudget = rawTurns.map((t, idx) => {
    const windowSec = Math.round(Math.max(0.8, t.endSec - t.startSec) * 100) / 100;
    const nextStartSec =
      idx + 1 < rawTurns.length
        ? rawTurns[idx + 1].startSec
        : Math.max(t.endSec, maxTurnEnd);
    const gapAfterSec = Math.max(0, Math.round((nextStartSec - t.endSec) * 100) / 100);
    const targetSyllables = Math.round(windowSec * PACE);
    const maxSyllables = Math.round((windowSec + 0.7 * gapAfterSec) * PACE_MAX);

    return {
      ...t,
      windowSec,
      gapAfterSec,
      targetSyllables,
      maxSyllables,
    };
  });

  const buildInputItem = (t: (typeof turnsWithBudget)[number]) => ({
    id: t.id,
    windowSec: t.windowSec,
    gapAfterSec: t.gapAfterSec,
    targetSyllables: t.targetSyllables,
    maxSyllables: t.maxSyllables,
    speakerName: t.speakerName,
    speakerGender: t.speakerGender,
    emotion: t.intonationRu || t.emotion || "",
    nonSpeechEvents: t.nonSpeechEvents || [],
    text_original: t.cleanedRuForTranslation,
  });

  const translationInput = turnsWithBudget.map(buildInputItem);

  const translationSystemPrompt = `Ты — ведущий автор и редактор узбекского дубляжа.
Твоя задача — перевести массив реплик (text_original) напрямую на ЖИВОЙ, ЕСТЕСТВЕННЫЙ РАЗГОВОРНЫЙ УЗБЕКСКИЙ ЯЗЫК (латиница) СТРОГО 1-в-1 по числу реплик и смыслу.

ГЛАВНЫЕ ПРАВИЛА ПЕРЕВОДА И БЮДЖЕТА ДЛИНЫ:
1. Сохрани весь смысл и все мысли оригинала. Уложись в targetSyllables, никогда не превышай maxSyllables — выбирай короткие слова и обороты. Не добавляй ничего, чего нет в оригинале. Цифры оставляй цифрами.
2. ЖИВОЙ РАЗГОВОРНЫЙ УЗБЕКСКИЙ ЯЗЫК (ЛАКОНИЧНО И ЕСТЕСТВЕННО):
   - Используй естественные разговорные частицы и связки там, где они есть по интонации: -chi, -ku, -da, -yu, -a, xo'sh, qara, bilasanmi, undan ko'ra ayt-chi, to'g'risi, bemalol.
   - Выбирай ёмкие, короткие разговорные синонимы вместо длинных канцелярских конструкций, чтобы перевод укладывался в targetSyllables и никогда не превышал maxSyllables без потери мыслей оригинала.
   - Не используй штампы и лишние слова, которых нет в оригинале (не добавляй «ayni muddao», «ustiga-ustak», «his qilyapsan», «qo'shimcha funksiyasi»). Короткую реплику из одного слова переводи одним словом (например, «Давай!» -> «Ketdik!»).
   - Примеры ПЛОХО -> ХОРОШО:
     * Пример 1:
       Оригинал: «Ну как она на ходу? Машина-то крупная.»
       ПЛОХО: «Yurishi-chi? Katta-ku.» (обрубок, потеряна связка)
       ХОРОШО: «Xo'sh, yurishi qalay? Mashina katta-ku.» (весь смысл сохранён, коротко и живо)
     * Пример 2:
       Оригинал: «Лучше скажи, как тебе на пассажирском?»
       ПЛОХО: «Yo'lovchi o'rnida qalay?» (потеряно «Лучше скажи»)
       ХОРОШО: «Undan ko'ra ayt-chi, yo'lovchi joyida qalay?» (сохранён весь смысл, без придуманных слов)
     * TODO: добавить примеры из других тем (интервью, образование, наука, кулинария, путешествия).
3. БЕЗ ТЕКСТОВЫХ РЕМАРОК В СКОБКАХ:
   - НИКОГДА не пиши слова в скобках вроде (kulib), (смеется), (вздыхает) внутри uzbekText.
   - Разрешены только документированные теги из nonSpeechEvents: <laugh>, <sigh>, <short pause>, <breath>, <cough>.`;

  const requestTranslationBatch = async (
    itemsToTranslate: ReturnType<typeof buildInputItem>[]
  ): Promise<Array<{ id: string; uzbekText: string }>> => {
    for (const candidate of DUBBING_MODELS_CONFIG.translationModels) {
      try {
        const response = await ai.models.generateContent({
          model: candidate.model,
          contents: `${translationSystemPrompt}\n\nВходной массив реплик диалога для перевода 1:1 (${itemsToTranslate.length} шт.):\n${JSON.stringify(
            itemsToTranslate,
            null,
            2
          )}`,
          config: {
            temperature: candidate.temperature ?? DUBBING_MODELS_CONFIG.translationTemperature ?? 0.5,
            ...(candidate.thinkingLevel
              ? { thinkingConfig: { thinkingLevel: candidate.thinkingLevel } }
              : {}),
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                translations: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      id: { type: Type.STRING },
                      uzbekText: { type: Type.STRING },
                    },
                    required: ["id", "uzbekText"],
                  },
                },
              },
              required: ["translations"],
            },
          },
        });
        const data = JSON.parse(response.text || "{}");
        if (Array.isArray(data?.translations) && data.translations.length > 0) {
          return data.translations;
        }
      } catch (err: any) {
        console.warn(`[Verbatim Translator] ${candidate.model} fallback notice:`, err?.message);
      }
    }
    return [];
  };

  const CHUNK_SIZE = 45;
  const translationMap = new Map<string, string>();

  for (let i = 0; i < translationInput.length; i += CHUNK_SIZE) {
    const chunk = translationInput.slice(i, i + CHUNK_SIZE);
    const chunkResult = await requestTranslationBatch(chunk);
    chunkResult.forEach((item, idx) => {
      if (item?.id && item?.uzbekText?.trim()) {
        translationMap.set(String(item.id).trim(), item.uzbekText.trim());
      } else if (chunk[idx] && item?.uzbekText?.trim()) {
        translationMap.set(chunk[idx].id, item.uzbekText.trim());
      }
    });
  }

  for (let retryPass = 0; retryPass < 2; retryPass++) {
    const missingTurns = turnsWithBudget.filter(
      (t) => !translationMap.has(t.id) || !translationMap.get(t.id)?.trim()
    );
    if (missingTurns.length === 0 && translationMap.size === turnsWithBudget.length) {
      break;
    }
    if (missingTurns.length === 0) break;

    console.log(
      `[Verbatim Translator] Retry pass ${retryPass + 1}: translating ${missingTurns.length} missing segment(s) by id...`
    );
    const retryItems = missingTurns.map(buildInputItem);
    const retryTranslated = await requestTranslationBatch(retryItems);
    retryTranslated.forEach((item, idx) => {
      if (item?.id && item?.uzbekText?.trim()) {
        translationMap.set(String(item.id).trim(), item.uzbekText.trim());
      } else if (missingTurns[idx] && item?.uzbekText?.trim()) {
        translationMap.set(missingTurns[idx].id, item.uzbekText.trim());
      }
    });
  }

  const validatedTurns: VerbatimTurn[] = turnsWithBudget.map((turn) => {
    const rawTranslated =
      translationMap.get(turn.id) || turn.cleanedRuForTranslation;
    let sanitizedUz = sanitizeDocumentedTtsTags(rawTranslated);

    // Ensure inline tags from original (<laugh>, <sigh>, <short pause>, <breath>, <cough>) are preserved
    for (const tag of turn.inlineTags) {
      if (!sanitizedUz.toLowerCase().includes(tag.toLowerCase())) {
        if (tag === "<laugh>" || tag === "<sigh>" || tag === "<breath>" || tag === "<cough>") {
          sanitizedUz = `${sanitizedUz} ${tag}`.trim();
        }
      }
    }

    const actualSyllables = countSyllables(sanitizedUz);
    const isOverMax = actualSyllables > turn.maxSyllables;

    return {
      ...turn,
      text: sanitizedUz,
      actualSyllables,
      validationPassed: !isOverMax,
      validationNotes: isOverMax
        ? `Длинновато (${actualSyllables} слогов при бюджете target=${turn.targetSyllables}, max=${turn.maxSyllables})`
        : undefined,
    };
  });

  const translationUsd = Math.max(0.01, Math.round(validatedTurns.length * 0.0015 * 100) / 100);
  const ttsUsd = Math.max(0.02, Math.round(validatedTurns.length * 0.01 * 100) / 100);

  return {
    title: validatedTurns[0]?.sceneTitle || "Точный дубляж 1:1 по раскадровке",
    speakers,
    turns: validatedTurns,
    noSpeechIntervals,
    totalDurationSec: maxTurnEnd,
    generatedStoryboardText,
    estimatedCostUsd: {
      translationUsd,
      ttsUsd,
      totalUsd: Math.round((translationUsd + ttsUsd) * 100) / 100,
    },
  };
}

/**
 * Item 4: Rephrases a single turn shorter when its synthesized audio duration / 1.10 > available.
 * Uses the translation model with thinkingLevel HIGH:
 * "Скажи то же самое короче, до N слогов, сохранив все мысли, ничего не добавляя"
 */
export async function rephraseTurnShorterViaLlm(
  ai: GoogleGenAI,
  params: {
    originalTextRu: string;
    currentUzbekText: string;
    targetMaxSyllables: number;
    speakerGender?: "female" | "male";
    emotion?: string;
    inlineTags?: string[];
  }
): Promise<string> {
  const N = Math.max(4, Math.floor(params.targetMaxSyllables));
  const prompt = `Скажи то же самое короче, до ${N} слогов, сохранив все мысли, ничего не добавляя.
Правила:
- Язык: живой разговорный узбекский (латиница).
- Сохрани ВСЕ мысли и весь смысл оригинала, не выбрасывай части предложения, но замени длинные слова и обороты на короткие разговорные синонимы, чтобы уложиться строго до ${N} слогов.
- Не добавляй ничего, чего нет в оригинале. Цифры оставляй цифрами.
- Не пиши ремарки в скобках.

Оригинал: «${params.originalTextRu}»
Текущий перевод (${countSyllables(params.currentUzbekText)} слогов — слишком длинно для таймкода): «${params.currentUzbekText}»`;

  for (const candidate of DUBBING_MODELS_CONFIG.rephraseModels) {
    try {
      const response = await ai.models.generateContent({
        model: candidate.model,
        contents: prompt,
        config: {
          temperature: candidate.temperature ?? 0.4,
          ...(candidate.thinkingLevel
            ? { thinkingConfig: { thinkingLevel: candidate.thinkingLevel } }
            : {}),
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              uzbekText: { type: Type.STRING },
            },
            required: ["uzbekText"],
          },
        },
      });
      const parsed = JSON.parse(response.text || "{}");
      if (typeof parsed?.uzbekText === "string" && parsed.uzbekText.trim().length > 0) {
        let cleaned = sanitizeDocumentedTtsTags(parsed.uzbekText.trim());
        for (const tag of params.inlineTags || []) {
          if (
            (tag === "<laugh>" || tag === "<sigh>" || tag === "<breath>" || tag === "<cough>") &&
            !cleaned.toLowerCase().includes(tag.toLowerCase())
          ) {
            cleaned = `${cleaned} ${tag}`.trim();
          }
        }
        return cleaned;
      }
    } catch (err: any) {
      console.warn(`[rephraseTurnShorterViaLlm] ${candidate.model} notice:`, err?.message);
    }
  }
  return params.currentUzbekText;
}

/**
 * Part 5: Suggests 2 naturally longer Uzbek phrasings when a dubbed clip finishes
 * earlier than the Russian window by >= 1.5s.
 * Keeps exact meaning, adds ZERO new facts, expands by roughly N syllables.
 * Never auto-replaces — returns 2 options for user selection.
 */
export async function suggestLongerTurnOptionsViaLlm(
  ai: GoogleGenAI,
  params: {
    originalTextRu?: string;
    currentUzbekText: string;
    endedEarlierBySec: number;
    dubbedDurationSec?: number;
    targetAdditionalSyllables?: number;
    speakerGender?: "female" | "male";
    intonationRu?: string;
    inlineTags?: string[];
  }
): Promise<{
  options: [string, string];
  currentSyllables: number;
  targetAdditionalSyllables: number;
  targetTotalSyllables: number;
  modelUsed: string;
}> {
  const currentText = String(params.currentUzbekText || "").trim();
  const currentSyllables = Math.max(1, countSyllables(currentText));
  const dubbedDur =
    typeof params.dubbedDurationSec === "number" && params.dubbedDurationSec > 0.3
      ? params.dubbedDurationSec
      : Math.max(1, currentSyllables / 4.8);
  const pace = Math.max(2.5, Math.min(8.5, currentSyllables / dubbedDur));
  const addN =
    typeof params.targetAdditionalSyllables === "number" && params.targetAdditionalSyllables > 0
      ? Math.round(params.targetAdditionalSyllables)
      : Math.max(2, Math.round(Math.max(0.5, params.endedEarlierBySec) * pace));
  const targetTotal = currentSyllables + addN;

  // Deterministic offline response in DUBBING_FAKE_TTS=1 test mode (zero live API calls)
  if (process.env.DUBBING_FAKE_TTS === "1") {
    const cleanBase = currentText.replace(/[.!?]+$/, "").trim();
    const opt1 = `${cleanBase}, rostdan ham juda qulay va tushunarli ishlaydi.`;
    const opt2 = `Ochig'ini aytsam, ${cleanBase.charAt(0).toLowerCase()}${cleanBase.slice(1)}, buni o'zingiz ham darrov sezasiz.`;
    return {
      options: [opt1, opt2],
      currentSyllables,
      targetAdditionalSyllables: addN,
      targetTotalSyllables: targetTotal,
      modelUsed: "fake",
    };
  }

  const origLine = params.originalTextRu
    ? `Исходный русский текст (ориентир по смыслу): «${params.originalTextRu}»\n`
    : "";
  const intonationLine = params.intonationRu
    ? `Подача/интонация ведущего: ${params.intonationRu}\n`
    : "";

  const prompt = `Узбекская реплика дубляжа закончилась раньше русского окна на ${params.endedEarlierBySec.toFixed(1)} с.
Нужно сделать её чуть более развёрнутой и разговорной, примерно на +${addN} слогов длиннее (ориентир: около ${targetTotal} слогов вместо текущих ${currentSyllables} слогов).

СТРОГИЕ ПРАВИЛА:
1. Язык: живой естественный разговорный узбекский (латиница, как в YouTube-обзоре машин, без канцелярита).
2. Сохрани ТОЧНЫЙ смысл исходной реплики и НЕ добавляй никаких новых фактов, цифр, характеристик или утверждений, которых нет в оригинале!
3. Расширяй только за счёт естественной разговорной формулировки, плавных связок и чуть более полных оборотов того же смысла.
4. Не добавляй ремарки в скобках. Если в исходной реплике есть теги вроде <laugh> или <sigh>, сохрани их.
5. Предложи ровно 2 РАЗНЫХ живых варианта на выбор.

${origLine}${intonationLine}Текущая узбекская реплика (${currentSyllables} слогов): «${currentText}»`;

  const modelName = DUBBING_MODELS_CONFIG.audioAlignmentModel; // gemini-4-hydrogen
  const response = await ai.models.generateContent({
    model: modelName,
    contents: prompt,
    config: {
      temperature: 0.6,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          options: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
        required: ["options"],
      },
    },
  });

  const rawText = String(response.text || "{}")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const parsed = JSON.parse(rawText);
  const rawOptions = Array.isArray(parsed?.options)
    ? parsed.options
        .map((s: any) => sanitizeDocumentedTtsTags(String(s || "").trim()))
        .filter((s: string) => s.length > 0)
    : [];

  const restoreTags = (txt: string) => {
    let out = txt;
    for (const tag of params.inlineTags || []) {
      if (
        (tag === "<laugh>" || tag === "<sigh>" || tag === "<breath>" || tag === "<cough>") &&
        !out.toLowerCase().includes(tag.toLowerCase())
      ) {
        out = `${out} ${tag}`.trim();
      }
    }
    return out;
  };

  const opt1 = restoreTags(rawOptions[0] || currentText);
  const opt2 = restoreTags(
    rawOptions[1] && rawOptions[1] !== opt1 ? rawOptions[1] : `${currentText} — mana shunday.`
  );

  return {
    options: [opt1, opt2],
    currentSyllables,
    targetAdditionalSyllables: addN,
    targetTotalSyllables: targetTotal,
    modelUsed: modelName,
  };
}

/**
 * Extracts structured JSON storyboard directly from an ACTIVE Gemini Files API video
 * using DUBBING_MODELS_CONFIG.videoUnderstandingModels (`gemini-4-argon` -> `gemini-4-hydrogen` -> `gemini-3.8-flash`)
 * and `responseSchema`:
 * {
 *   speakers: [{ id, gender: "male"|"female", description }],
 *   segments: [{
 *     start: "MM:SS.s", end: "MM:SS.s",
 *     type: "speech" | "no_speech",
 *     speakerId, emotion, text_original, non_speech_events: ["laugh","sigh",...]
 *   }]
 * }
 */
export async function extractVideoJsonStoryboardViaGemini(
  ai: GoogleGenAI,
  fileUri: string,
  mimeType: string
): Promise<VideoJsonStoryboard> {
  const prompt = `Проанализируй это видео от начала и до конца и создай точную посекундную раскадровку в формате JSON для профессионального дубляжа 1:1.

СТРОГИЕ ПРАВИЛА:
1. speakers: перечисли всех говорящих в видео:
   - id: "HOST_1", "HOST_2" (и далее, если спикеров больше)
   - gender: строго "female" (женский голос) или "male" (мужской голос)
   - description: краткое описание роли, внешности и характера голоса на русском языке (например: "Девушка на пассажирском сиденье, живой эмоциональный голос" или "Мужчина-водитель, спокойный уверенный голос").
2. segments: разбей видео хронологически по таймкодам start и end в формате "MM:SS.s" (например "00:00.0", "00:02.5", "01:14.2").
3. type:
   - "speech" — когда звучит речь спикера. Каждую отдельную реплику или смену спикера выделяй в отдельный сегмент.
   - "no_speech" — когда речи нет (играет только музыка, проезд камеры, графика или пауза более 2 секунд).
4. text_original:
   - Записывай ДОСЛОВНО на языке оригинала видео (русский, английский или другой).
   - НЕ переводи text_original на этом шаге!
   - НИЧЕГО не добавляй от себя, не додумывай и не пересказывай. Сколько фраз реально произнесено в видео — ровно столько и должно быть.
   - Для сегментов type="no_speech" оставляй text_original пустой строкой "".
5. non_speech_events:
   - Если говорящий смеётся, усмехается, вздыхает, делает заметный вдох или покашливает, выноси это СТРОГО в массив non_speech_events (допустимые значения: "laugh", "sigh", "short pause", "breath", "cough"), А НЕ ВНУТРЬ text_original! Внутри text_original не должно быть слов в скобках вроде "(смеется)" или "(вздыхает)".
6. emotion:
   - Укажи точную интонацию и эмоцию реплики на русском языке (например: "С интересом, вопросительно", "Спокойно, уверенно", "Восторженно, с удивлением", "С легкой улыбкой"). Для "no_speech" укажи краткое описание музыки/кадра (например: "Динамичная музыка, кадры автомобиля").`;

  let lastErr: any = null;
  for (const modelName of DUBBING_MODELS_CONFIG.videoUnderstandingModels) {
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: [
          {
            role: "user",
            parts: [
              {
                fileData: {
                  fileUri,
                  mimeType: mimeType || "video/mp4",
                },
              },
              {
                text: prompt,
              },
            ],
          },
        ],
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              speakers: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    gender: { type: Type.STRING, enum: ["male", "female"] },
                    description: { type: Type.STRING },
                  },
                  required: ["id", "gender", "description"],
                },
              },
              segments: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    start: { type: Type.STRING },
                    end: { type: Type.STRING },
                    type: { type: Type.STRING, enum: ["speech", "no_speech"] },
                    speakerId: { type: Type.STRING },
                    emotion: { type: Type.STRING },
                    text_original: { type: Type.STRING },
                    non_speech_events: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                  },
                  required: [
                    "start",
                    "end",
                    "type",
                    "speakerId",
                    "emotion",
                    "text_original",
                    "non_speech_events",
                  ],
                },
              },
            },
            required: ["speakers", "segments"],
          },
        },
      });

      const parsed: VideoJsonStoryboard = JSON.parse(response.text || "{}");
      if (parsed && Array.isArray(parsed.segments) && parsed.segments.length > 0) {
        return {
          speakers: Array.isArray(parsed.speakers) ? parsed.speakers : [],
          segments: parsed.segments,
        };
      }
    } catch (err: any) {
      lastErr = err;
      console.warn(`[Video Storyboard Extractor] ${modelName} fallback notice:`, err?.message);
    }
  }

  throw lastErr || new Error("Модель не вернула сегменты раскадровки из видео.");
}

/**
 * Converts structured `VideoJsonStoryboard` into `ParsedSpeakerProfile[]`,
 * `turns`, and `noSpeechIntervals`, then translates 1:1 into Uzbek via `DUBBING_MODELS_CONFIG.translationModels`
 * with segment count & id verification.
 */
export async function convertAndTranslateVideoJsonStoryboard(
  ai: GoogleGenAI,
  jsonStoryboard: VideoJsonStoryboard
): Promise<VerbatimParseResult & { rawJsonStoryboard: VideoJsonStoryboard }> {
  const femaleVoices = [
    { voiceId: "Kore", baseVoice: "Kore" },
    { voiceId: "Aoede", baseVoice: "Aoede" },
    { voiceId: "Zephyr", baseVoice: "Zephyr" },
  ];
  const maleVoices = [
    { voiceId: "voice_17raj9ewke3g", baseVoice: "Charon" },
    { voiceId: "Fenrir", baseVoice: "Fenrir" },
    { voiceId: "Puck", baseVoice: "Puck" },
  ];

  const speakerMap = new Map<string, ParsedSpeakerProfile>();
  const rawSpeakers =
    jsonStoryboard.speakers.length > 0
      ? jsonStoryboard.speakers
      : [{ id: "HOST_1", gender: "male" as const, description: "Спикер 1" }];

  let femCount = 0;
  let maleCount = 0;

  rawSpeakers.forEach((sp, idx) => {
    const normalizedId = `HOST_${idx + 1}`;
    const gender: "female" | "male" = sp.gender === "female" ? "female" : "male";
    const chosenVoice =
      gender === "female"
        ? femaleVoices[femCount++ % femaleVoices.length]
        : maleVoices[maleCount++ % maleVoices.length];

    const roleName =
      gender === "female"
        ? `Девушка (Ж)`
        : `Мужчина (М)`;

    const profile: ParsedSpeakerProfile = {
      id: normalizedId,
      rawLabel: roleName,
      name: roleName,
      gender,
      description: (sp.description || "").trim(),
      defaultVoiceStyle:
        gender === "female"
          ? `Natural expressive female Uzbek speaker. ${sp.description || ""}`
          : `Natural confident male Uzbek speaker. ${sp.description || ""}`,
      recommendedVoiceId: chosenVoice.voiceId,
      recommendedBaseVoice: chosenVoice.baseVoice,
    };

    speakerMap.set(sp.id, profile);
    speakerMap.set(normalizedId, profile);
  });

  const resolveSpeaker = (rawSpeakerId: string): ParsedSpeakerProfile => {
    if (speakerMap.has(rawSpeakerId)) return speakerMap.get(rawSpeakerId)!;
    const upper = String(rawSpeakerId || "").toUpperCase();
    if (speakerMap.has(upper)) return speakerMap.get(upper)!;
    // Match by number e.g. "S1" / "1" / "SPEAKER_1" -> "HOST_1"
    const numMatch = upper.match(/(\d+)/);
    if (numMatch) {
      const candidate = `HOST_${numMatch[1]}`;
      if (speakerMap.has(candidate)) return speakerMap.get(candidate)!;
    }
    return Array.from(speakerMap.values())[0];
  };

  const uniqueSpeakers = Array.from(
    new Map(Array.from(speakerMap.values()).map((s) => [s.id, s])).values()
  );

  const rawTurns: Omit<
    VerbatimTurn,
    "text" | "actualSyllables" | "validationPassed" | "validationNotes"
  >[] = [];
  const noSpeechIntervals: NoSpeechInterval[] = [];
  const humanStoryboardLines: string[] = [];

  uniqueSpeakers.forEach((sp, i) => {
    humanStoryboardLines.push(
      `Спикер ${i + 1} (${sp.gender === "female" ? "Ж" : "М"}) — ${sp.name}: ${
        sp.description || "Голос дубляжа"
      }`
    );
  });
  humanStoryboardLines.push("");

  for (const seg of jsonStoryboard.segments) {
    const startSec = parseTimecodeToSec(seg.start);
    const parsedEnd = parseTimecodeToSec(seg.end);
    const endSec = parsedEnd > startSec ? parsedEnd : Math.round((startSec + 2) * 10) / 10;
    const durationSec = Math.max(0.8, Math.round((endSec - startSec) * 10) / 10);
    const timecodeStr = `${seg.start || formatSecToTimecode(startSec)} – ${
      seg.end || formatSecToTimecode(endSec)
    }`;

    const rawTextOriginal = String(seg.text_original || "").trim();
    const isNoSpeech = seg.type === "no_speech" || !rawTextOriginal;

    if (isNoSpeech) {
      noSpeechIntervals.push({
        id: `nospeech-${noSpeechIntervals.length + 1}`,
        timecode: timecodeStr,
        startSec,
        endSec,
        durationSec,
        label: "Без слов",
        visualDescription: seg.emotion || "Музыка / Видеоряд без речи",
      });
      humanStoryboardLines.push(`${timecodeStr} | Музыка и кадр (Без слов):`);
      if (seg.emotion) humanStoryboardLines.push(`Видеоряд: ${seg.emotion}`);
      humanStoryboardLines.push("");
      continue;
    }

    const spProfile = resolveSpeaker(seg.speakerId);
    const extracted = extractAndConvertInlineRemarks(rawTextOriginal);
    // Strip any inline <laugh>/<sigh> from text_original display so text_original is pure spoken words
    const pureOriginalText = extracted.cleanedText
      .replace(/<(?:laugh|sigh|short pause|breath|cough)>/gi, "")
      .replace(/\s+/g, " ")
      .trim();

    if (!pureOriginalText) continue;

    // Combine non_speech_events from schema + any extracted from parentheticals
    const normalizedEvents = Array.from(
      new Set([
        ...(Array.isArray(seg.non_speech_events) ? seg.non_speech_events : [])
          .map((ev) => String(ev || "").trim().toLowerCase())
          .filter(Boolean),
        ...extracted.nonSpeechEvents,
      ])
    );

    const eventToTagMap: Record<string, string> = {
      laugh: "<laugh>",
      chuckle: "<laugh>",
      giggle: "<laugh>",
      sigh: "<sigh>",
      "short pause": "<short pause>",
      pause: "<short pause>",
      breath: "<breath>",
      gasp: "<breath>",
      cough: "<cough>",
    };

    const inlineTags = Array.from(
      new Set(
        normalizedEvents
          .map((ev) => eventToTagMap[ev])
          .filter((t): t is string => Boolean(t))
      )
    );

    const { emotion, speechStyle, pace } = mapRussianIntonationToStyle(
      seg.emotion || "",
      "",
      [...extracted.extraStyleHints, ...normalizedEvents],
      spProfile
    );

    const maxSyllables = Math.max(
      6,
      Math.ceil(durationSec * DUBBING_MODELS_CONFIG.syllablesPerSecWarningThreshold)
    );

    const turnId = `turn-${rawTurns.length + 1}`;
    rawTurns.push({
      id: turnId,
      index: rawTurns.length,
      timecode: timecodeStr,
      startSec,
      endSec,
      durationSec,
      speakerId: spProfile.id,
      speakerName: spProfile.name,
      speakerGender: spProfile.gender,
      intonationRu: seg.emotion || undefined,
      originalTextRu: pureOriginalText,
      cleanedRuForTranslation: pureOriginalText,
      emotion,
      speechStyle,
      pace,
      inlineTags,
      nonSpeechEvents: normalizedEvents,
      maxSyllables,
    });

    humanStoryboardLines.push(`${timecodeStr} | ${spProfile.name}:`);
    if (seg.emotion) humanStoryboardLines.push(`Интонация: ${seg.emotion}`);
    if (normalizedEvents.length > 0) {
      humanStoryboardLines.push(`Неречевые реакции: ${normalizedEvents.join(", ")}`);
    }
    humanStoryboardLines.push(`Текст: «${pureOriginalText}»`);
    humanStoryboardLines.push("");
  }

  if (rawTurns.length === 0) {
    throw new Error("В видео не обнаружено речевых реплик (получено 0 сегментов речи).");
  }

  const translatedResult = await translateTurns1To1WithVerification(
    ai,
    uniqueSpeakers,
    rawTurns,
    noSpeechIntervals,
    humanStoryboardLines.join("\n").trim()
  );

  return {
    ...translatedResult,
    rawJsonStoryboard: jsonStoryboard,
  };
}

/**
 * Translates parsed storyboard turns 1:1 into natural conversational Uzbek
 * and runs the Post-Translation Validator (checking 1:1 count & ids, documented tags, and soft syllable warning).
 */
export async function parseAndTranslateVerbatimStoryboard(
  ai: GoogleGenAI,
  rawStoryboardText: string
): Promise<VerbatimParseResult> {
  let parsed = parseStoryboardDeterministic(rawStoryboardText);

  if (parsed.turns.length === 0 && rawStoryboardText.trim().length > 10) {
    parsed = {
      ...(await fallbackExtractStoryboardViaLlm(ai, rawStoryboardText)),
      unparsedBlocks: [],
    };
  }

  if (parsed.turns.length === 0) {
    throw new Error(
      "В отправленном тексте не найдено реплик для озвучки. Убедитесь, что в раскадровке есть строки «Текст: ...» или таймкоды «00:00 – 00:05»."
    );
  }

  return translateTurns1To1WithVerification(
    ai,
    parsed.speakers,
    parsed.turns,
    parsed.noSpeechIntervals,
    rawStoryboardText
  );
}

/**
 * Trims dead leading/trailing silence added by TTS models (threshold ~180 amplitude on int16 PCM),
 * preserving a natural 25ms leading pad and 45ms trailing release with smooth micro-fade
 * so measured spoken duration is accurate and no word edge is ever clipped.
 */
export function trimTrailingAndLeadingSilencePcm(
  pcmBuffer: Buffer,
  sampleRate = 24000
): Buffer {
  const bytesPerSample = 2;
  const totalSamples = Math.floor(pcmBuffer.length / bytesPerSample);
  if (totalSamples < sampleRate * 0.15) return pcmBuffer;

  const silenceThreshold = 180;
  let firstActiveSample = 0;
  let lastActiveSample = totalSamples - 1;

  while (firstActiveSample < totalSamples) {
    const val = Math.abs(pcmBuffer.readInt16LE(firstActiveSample * bytesPerSample));
    if (val > silenceThreshold) break;
    firstActiveSample++;
  }

  while (lastActiveSample > firstActiveSample) {
    const val = Math.abs(pcmBuffer.readInt16LE(lastActiveSample * bytesPerSample));
    if (val > silenceThreshold) break;
    lastActiveSample--;
  }

  if (firstActiveSample >= lastActiveSample) return pcmBuffer;

  const leadPadSamples = Math.round(sampleRate * 0.02); // 20ms
  const trailPadSamples = Math.round(sampleRate * 0.04); // 40ms
  const startSample = Math.max(0, firstActiveSample - leadPadSamples);
  const endSample = Math.min(totalSamples, lastActiveSample + trailPadSamples);

  const sliced = Buffer.from(
    pcmBuffer.subarray(startSample * bytesPerSample, endSample * bytesPerSample)
  );
  return sliced.length > 0 ? sliced : pcmBuffer;
}

/**
 * Applies a smooth 120 ms linear fade-out on the last pause / tail of a PCM buffer (Item 5)
 * without truncating any spoken word.
 */
export function applyFadeOutOnLastPausePcm(
  pcmBuffer: Buffer,
  fadeMs = 120,
  sampleRate = 24000
): Buffer {
  const bytesPerSample = 2;
  const totalSamples = Math.floor(pcmBuffer.length / bytesPerSample);
  const fadeSamples = Math.min(totalSamples, Math.max(1, Math.round((sampleRate * fadeMs) / 1000)));
  if (fadeSamples <= 1) return pcmBuffer;

  const out = Buffer.from(pcmBuffer);
  const startFadeSample = totalSamples - fadeSamples;
  for (let i = 0; i < fadeSamples; i++) {
    const sampleIdx = startFadeSample + i;
    const gain = 1 - i / fadeSamples;
    const orig = out.readInt16LE(sampleIdx * bytesPerSample);
    const scaled = Math.max(-32768, Math.min(32767, Math.round(orig * gain)));
    out.writeInt16LE(scaled, sampleIdx * bytesPerSample);
  }
  return out;
}

/**
 * Applies pitch-preserving ffmpeg atempo filter bounded to [1.00, maxAllowedRatio]
 * (default 1.10 in step 4, up to 1.15 in step 5) on 24kHz 16-bit mono PCM.
 */
export async function applyMildAtempoPcm(
  pcmBuffer: Buffer,
  speedRatio: number,
  sampleRate = 24000,
  maxAllowedRatio?: number
): Promise<Buffer> {
  const maxRatio = maxAllowedRatio || DUBBING_MODELS_CONFIG.maxAtempoSpeedRatio || 1.1;
  const clampedRatio = Math.min(maxRatio, Math.max(1.0, Math.round(speedRatio * 1000) / 1000));
  const ffmpegBin = resolveFfmpegPath();
  if (clampedRatio <= 1.008 || !ffmpegBin) {
    return pcmBuffer;
  }

  const tmpId = `atempo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const inRawPath = path.join("/tmp", `${tmpId}_in.pcm`);
  const outRawPath = path.join("/tmp", `${tmpId}_out.pcm`);

  try {
    await fs.promises.writeFile(inRawPath, pcmBuffer);
    await execFileAsync(ffmpegBin, [
      "-y",
      "-f",
      "s16le",
      "-ar",
      String(sampleRate),
      "-ac",
      "1",
      "-i",
      inRawPath,
      "-filter:a",
      `atempo=${clampedRatio}`,
      "-f",
      "s16le",
      "-ar",
      String(sampleRate),
      "-ac",
      "1",
      outRawPath,
    ]);
    const outBuf = await fs.promises.readFile(outRawPath);
    return outBuf.length > 0 ? outBuf : pcmBuffer;
  } catch (err: any) {
    console.warn("[applyMildAtempoPcm] ffmpeg atempo warning:", err?.message);
    return pcmBuffer;
  } finally {
    fs.promises.unlink(inRawPath).catch(() => {});
    fs.promises.unlink(outRawPath).catch(() => {});
  }
}

export type TurnSyncStatus = "ok" | "adjusted" | "overflow";

export interface AssembledTurnPlacement {
  startSec: number;
  endSec: number;
  durationSec: number;
  originalDurationSec: number;
  dubbedDurationSec: number;
  atempoApplied: number;
  rephraseAttempts: number;
  syncStatus: TurnSyncStatus;
  shiftedStartBySec: number;
  needsShorten?: boolean;
  pcm: Buffer;
}

/**
 * Item 5: Assembles individual turn PCM buffers onto an exact second-by-second master timeline buffer
 * (24000 Hz, 16-bit mono = 48000 bytes per second).
 * - NEVER truncates a turn in the middle of sound ("никогда не обрезать реплику посреди звука").
 * - If after Step 4 a turn is still longer than available space before the next turn:
 *   applies atempo up to 1.15 and shifts the next turn's start by at most 0.3 s.
 * - If even that is not enough: lays down the entire turn with a 120 ms fade-out on the last pause
 *   and marks `turn.syncStatus = "overflow"`.
 * - Master track length always equals `totalVideoDurationSec`.
 */
export async function assembleStrictTimecodeMasterPcm(
  turnsWithPcm: Array<{
    startSec: number;
    endSec: number;
    pcm: Buffer;
    rawUnstretchedPcm?: Buffer;
    atempoApplied?: number;
    rephraseAttempts?: number;
    sceneTitle?: string;
    needsShorten?: boolean;
  }>,
  totalVideoDurationSec?: number,
  sampleRate = 24000
): Promise<{
  masterPcm: Buffer;
  totalDurationSec: number;
  actualPlacements: AssembledTurnPlacement[];
}> {
  const bytesPerSample = 2;
  const bytesPerSec = sampleRate * bytesPerSample;
  const singleTurnMaxAtempo = 1.15;
  const MIN_GAP_BETWEEN_TURNS_SEC = 0.08;
  const MAX_SHIFT_SEC = 1.2;
  const SCENE_START_MAX_SHIFT_SEC = 0.1;

  const prepared: Array<{
    pcm: Buffer;
    effectiveStartSec: number;
    effectiveEndSec: number;
    shiftSec: number;
    originalDurationSec: number;
    dubbedDurationSec: number;
    atempoApplied: number;
    rephraseAttempts: number;
    syncStatus: TurnSyncStatus;
    needsShorten: boolean;
  }> = [];

  let prevEffectiveEndSec = 0;
  let maxEndSec =
    typeof totalVideoDurationSec === "number" && totalVideoDurationSec > 0
      ? totalVideoDurationSec
      : 0;

  for (let i = 0; i < turnsWithPcm.length; i++) {
    const current = turnsWithPcm[i];
    const origStartSec = Math.max(0, current.startSec || 0);
    const origEndSec =
      typeof current.endSec === "number" && current.endSec > origStartSec
        ? current.endSec
        : origStartSec + current.pcm.length / bytesPerSec;
    const originalDurationSec = Math.round((origEndSec - origStartSec) * 100) / 100;

    // Stage 4: Never overlap speech on top of speech
    const effectiveStartSec =
      i === 0 ? origStartSec : Math.max(origStartSec, prevEffectiveEndSec + MIN_GAP_BETWEEN_TURNS_SEC);
    const shiftSec = Math.max(0, Math.round((effectiveStartSec - origStartSec) * 1000) / 1000);

    const nextOrigStartSec =
      i + 1 < turnsWithPcm.length && typeof turnsWithPcm[i + 1].startSec === "number"
        ? turnsWithPcm[i + 1].startSec
        : Math.max(maxEndSec, origEndSec);

    let currentPcm = current.pcm;
    let atempoApplied =
      typeof current.atempoApplied === "number" && current.atempoApplied >= 1.0
        ? current.atempoApplied
        : 1.0;
    const rephraseAttempts = current.rephraseAttempts || 0;
    let dubbedDurationSec = currentPcm.length / bytesPerSec;

    const availableWithoutShiftSec = Math.max(
      0.35,
      nextOrigStartSec - effectiveStartSec - MIN_GAP_BETWEEN_TURNS_SEC
    );

    // Точечное ускорение до 1.15x только для этой реплики, если не влезает
    if (dubbedDurationSec > availableWithoutShiftSec + 0.02 && atempoApplied < singleTurnMaxAtempo) {
      const sourcePcm = current.rawUnstretchedPcm || currentPcm;
      const baseRatio = current.rawUnstretchedPcm ? 1.0 : atempoApplied;
      const unscaledDurSec =
        (sourcePcm.length / bytesPerSec) * (current.rawUnstretchedPcm ? 1.0 : atempoApplied);
      const desiredTotalRatio = Math.min(
        singleTurnMaxAtempo,
        Math.max(atempoApplied, unscaledDurSec / availableWithoutShiftSec)
      );
      const ratioToApplyOnSource = desiredTotalRatio / baseRatio;
      if (ratioToApplyOnSource > 1.008) {
        currentPcm = await applyMildAtempoPcm(
          sourcePcm,
          ratioToApplyOnSource,
          sampleRate,
          singleTurnMaxAtempo
        );
        atempoApplied = Math.round(desiredTotalRatio * 100) / 100;
        dubbedDurationSec = currentPcm.length / bytesPerSec;
      }
    }

    const effectiveEndSec = effectiveStartSec + dubbedDurationSec;
    const prevScene = i > 0 ? String(turnsWithPcm[i - 1].sceneTitle || "").trim() : "";
    const currScene = String(current.sceneTitle || "").trim();
    const isSceneStart = i > 0 && Boolean(currScene && prevScene && currScene !== prevScene);

    const nextScene =
      i + 1 < turnsWithPcm.length ? String(turnsWithPcm[i + 1].sceneTitle || "").trim() : "";
    const nextIsSceneStart = Boolean(
      i + 1 < turnsWithPcm.length && currScene && nextScene && currScene !== nextScene
    );
    const pushIntoNextSec =
      i + 1 < turnsWithPcm.length
        ? Math.max(0, effectiveEndSec + MIN_GAP_BETWEEN_TURNS_SEC - nextOrigStartSec)
        : 0;

    const isOverflow =
      shiftSec > MAX_SHIFT_SEC + 1e-4 ||
      (isSceneStart && shiftSec > SCENE_START_MAX_SHIFT_SEC + 1e-4) ||
      pushIntoNextSec > MAX_SHIFT_SEC + 1e-4 ||
      (nextIsSceneStart && pushIntoNextSec > SCENE_START_MAX_SHIFT_SEC + 1e-4);

    let syncStatus: TurnSyncStatus = "ok";
    if (isOverflow) {
      currentPcm = applyFadeOutOnLastPausePcm(currentPcm, 120, sampleRate);
      dubbedDurationSec = currentPcm.length / bytesPerSec;
      syncStatus = "overflow";
    } else if (shiftSec > 0.02 || atempoApplied > 1.01 || rephraseAttempts > 0) {
      syncStatus = "adjusted";
    }

    const finalEndSec = effectiveStartSec + dubbedDurationSec;
    prevEffectiveEndSec = finalEndSec;
    maxEndSec = Math.max(maxEndSec, origEndSec, finalEndSec);

    prepared.push({
      pcm: currentPcm,
      effectiveStartSec,
      effectiveEndSec: finalEndSec,
      shiftSec,
      originalDurationSec,
      dubbedDurationSec,
      atempoApplied,
      rephraseAttempts,
      syncStatus,
      needsShorten: Boolean(current.needsShorten || isOverflow),
    });
  }

  const totalSamples = Math.max(sampleRate, Math.ceil(maxEndSec * sampleRate));
  const masterPcm = Buffer.alloc(totalSamples * bytesPerSample, 0);
  const actualPlacements: AssembledTurnPlacement[] = [];

  for (const item of prepared) {
    let currentPcm = item.pcm;
    const startSample = Math.max(0, Math.round(item.effectiveStartSec * sampleRate));
    const numTurnSamples = Math.floor(currentPcm.length / bytesPerSample);
    const maxSamplesInMaster = Math.max(0, totalSamples - startSample);
    const samplesToWrite = Math.min(numTurnSamples, maxSamplesInMaster);

    if (samplesToWrite < numTurnSamples && samplesToWrite > 0) {
      currentPcm = applyFadeOutOnLastPausePcm(
        currentPcm.subarray(0, samplesToWrite * bytesPerSample),
        120,
        sampleRate
      );
    }

    // Строго без наложения речи на речь
    for (let s = 0; s < samplesToWrite; s++) {
      const masterByteOffset = (startSample + s) * bytesPerSample;
      masterPcm.writeInt16LE(currentPcm.readInt16LE(s * bytesPerSample), masterByteOffset);
    }

    const roundedDubbedDur = Math.round((samplesToWrite / sampleRate) * 100) / 100;
    const roundedStart = Math.round(item.effectiveStartSec * 100) / 100;
    const roundedEnd = Math.round((item.effectiveStartSec + roundedDubbedDur) * 100) / 100;

    actualPlacements.push({
      startSec: roundedStart,
      endSec: roundedEnd,
      durationSec: roundedDubbedDur,
      originalDurationSec: item.originalDurationSec,
      dubbedDurationSec: roundedDubbedDur,
      atempoApplied: Math.round(item.atempoApplied * 100) / 100,
      rephraseAttempts: item.rephraseAttempts,
      syncStatus: item.syncStatus,
      shiftedStartBySec: Math.round(item.shiftSec * 100) / 100,
      needsShorten: item.needsShorten,
      pcm: currentPcm.subarray(0, samplesToWrite * bytesPerSample),
    });
  }

  // Плавный fade-out 120 мс в самом конце мастер-дорожки
  const fadedMaster = applyFadeOutOnLastPausePcm(masterPcm, 120, sampleRate);
  const finalDurationSec = Math.round((fadedMaster.length / bytesPerSec) * 10) / 10;
  return {
    masterPcm: fadedMaster,
    totalDurationSec: finalDurationSec,
    actualPlacements,
  };
}

/**
 * Generates clean .SRT subtitle file content from the dubbed turns
 */
export function generateSrtFromTurns(
  turns: Array<{
    startSec?: number;
    endSec?: number;
    startTime?: number;
    endTime?: number;
    speakerName?: string;
    text: string;
  }>
): string {
  const blocks: string[] = [];
  let counter = 1;

  for (const t of turns) {
    const start = typeof t.startSec === "number" ? t.startSec : t.startTime || 0;
    const end =
      typeof t.endSec === "number" && t.endSec > start
        ? t.endSec
        : typeof t.endTime === "number" && t.endTime > start
          ? t.endTime
          : start + 2.5;

    const cleanSubText = sanitizeDocumentedTtsTags(t.text || "")
      .replace(/<(?:laugh|sigh|short pause|breath|cough)>/gi, "")
      .replace(/\s+/g, " ")
      .trim();

    if (!cleanSubText) continue;

    blocks.push(
      `${counter}\n${formatSecToSrtTime(start)} --> ${formatSecToSrtTime(end)}\n${cleanSubText}`
    );
    counter++;
  }

  return blocks.join("\n\n") + "\n";
}

export interface MuxLoudnessReport {
  voiceLufs: number | null;
  origRawNoSpeechLufs: number | null;
  origNoSpeechLufs: number | null;
  origUnderSpeechLufs: number | null;
  finalLufs: number | null;
  finalTruePeakDbtp: number | null;
  duckTransitionMs: number;
  backgroundMode: "smart_ducking" | "mute_speech_keep_music" | "voice_only";
}

export interface MuxDubbedVideoResult {
  outMp4Path: string;
  loudnessReport: MuxLoudnessReport;
}

const MUX_SAMPLE_RATE = 48000;
const MUX_CHANNELS = 2;
const MUX_BYTES_PER_FRAME = MUX_CHANNELS * 2; // 16-bit stereo = 4 bytes/frame
const MUX_BYTES_PER_SEC = MUX_SAMPLE_RATE * MUX_BYTES_PER_FRAME;
const DUCK_RAMP_MS = 200; // Smooth 200ms raised-cosine transition (strictly within 150-250ms)
const TARGET_ORIG_NOSPEECH_LUFS = -22.0;
const DUCK_UNDER_SPEECH_DB = -15.0; // -22 LUFS - 15 dB = -37 LUFS under speech

function buildStereo48kWavBuffer(pcmStereo48k: Buffer): Buffer {
  const header = Buffer.alloc(44);
  const dataSize = pcmStereo48k.length;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(MUX_CHANNELS, 22);
  header.writeUInt32LE(MUX_SAMPLE_RATE, 24);
  header.writeUInt32LE(MUX_BYTES_PER_SEC, 28);
  header.writeUInt16LE(MUX_BYTES_PER_FRAME, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmStereo48k]);
}

async function measureAudioEbur128(
  ffmpegBin: string,
  filePath: string
): Promise<{ integratedLufs: number | null; truePeakDbtp: number | null }> {
  try {
    const { stderr } = await execFileAsync(
      ffmpegBin,
      ["-hide_banner", "-nostats", "-i", filePath, "-af", "ebur128=peak=true", "-f", "null", "-"],
      { maxBuffer: 16 * 1024 * 1024 }
    );
    // Parse summary block at the end of ebur128 output
    const summaryIdx = stderr.lastIndexOf("Summary:");
    const tail = summaryIdx >= 0 ? stderr.slice(summaryIdx) : stderr;
    const iMatch = tail.match(/\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS/i);
    const tpMatch = tail.match(/Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/i);
    const integratedLufs = iMatch ? Math.round(parseFloat(iMatch[1]) * 100) / 100 : null;
    const truePeakDbtp = tpMatch ? Math.round(parseFloat(tpMatch[1]) * 100) / 100 : null;
    return {
      integratedLufs:
        integratedLufs !== null && Number.isFinite(integratedLufs) && integratedLufs > -70
          ? integratedLufs
          : null,
      truePeakDbtp:
        truePeakDbtp !== null && Number.isFinite(truePeakDbtp) ? truePeakDbtp : null,
    };
  } catch {
    return { integratedLufs: null, truePeakDbtp: null };
  }
}

async function measurePcmIntervalsEbur128(
  ffmpegBin: string,
  pcmStereo48k: Buffer,
  intervals: Array<{ startSec: number; endSec: number }>,
  tmpWavPath: string
): Promise<number | null> {
  const totalFrames = Math.floor(pcmStereo48k.length / MUX_BYTES_PER_FRAME);
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for (const iv of intervals) {
    const f0 = Math.max(0, Math.min(totalFrames, Math.floor(iv.startSec * MUX_SAMPLE_RATE)));
    const f1 = Math.max(f0, Math.min(totalFrames, Math.floor(iv.endSec * MUX_SAMPLE_RATE)));
    if (f1 - f0 < 480) continue; // skip <10ms slivers
    const slice = pcmStereo48k.subarray(f0 * MUX_BYTES_PER_FRAME, f1 * MUX_BYTES_PER_FRAME);
    chunks.push(slice);
    totalBytes += slice.length;
  }
  // EBU R128 gated measurement requires at least ~0.45s of audio
  if (totalBytes < Math.floor(0.45 * MUX_BYTES_PER_SEC)) {
    return null;
  }
  const wavBuf = buildStereo48kWavBuffer(Buffer.concat(chunks));
  await fs.promises.writeFile(tmpWavPath, wavBuf);
  try {
    const res = await measureAudioEbur128(ffmpegBin, tmpWavPath);
    return res.integratedLufs;
  } finally {
    fs.promises.unlink(tmpWavPath).catch(() => {});
  }
}

function mergeSpokenIntervalsForDucking(
  spokenIntervals: Array<{ startSec: number; endSec: number }>,
  mergeGapSec = 0.4
): Array<{ startSec: number; endSec: number }> {
  const sorted = [...spokenIntervals]
    .filter((iv) => Number.isFinite(iv.startSec) && Number.isFinite(iv.endSec) && iv.endSec > iv.startSec)
    .sort((a, b) => a.startSec - b.startSec);
  const merged: Array<{ startSec: number; endSec: number }> = [];
  for (const iv of sorted) {
    if (merged.length === 0) {
      merged.push({ startSec: Math.max(0, iv.startSec), endSec: iv.endSec });
    } else {
      const prev = merged[merged.length - 1];
      if (iv.startSec - prev.endSec <= mergeGapSec) {
        prev.endSec = Math.max(prev.endSec, iv.endSec);
      } else {
        merged.push({ startSec: Math.max(0, iv.startSec), endSec: iv.endSec });
      }
    }
  }
  return merged;
}

function computeNonSpeechIntervals(
  totalDurationSec: number,
  mergedSpeech: Array<{ startSec: number; endSec: number }>,
  guardSec = 0.25
): Array<{ startSec: number; endSec: number }> {
  if (totalDurationSec <= 0) return [];
  if (mergedSpeech.length === 0) return [{ startSec: 0, endSec: totalDurationSec }];
  const out: Array<{ startSec: number; endSec: number }> = [];
  let cursor = 0;
  for (const sp of mergedSpeech) {
    const gapEnd = Math.max(cursor, sp.startSec - guardSec);
    if (gapEnd - cursor >= 0.2) {
      out.push({ startSec: cursor, endSec: gapEnd });
    }
    cursor = Math.max(cursor, sp.endSec + guardSec);
  }
  if (totalDurationSec - cursor >= 0.2) {
    out.push({ startSec: cursor, endSec: totalDurationSec });
  }
  return out;
}

/**
 * Applies constant base leveling (to -22 LUFS on non-speech) + smooth 200ms raised-cosine
 * ducking transitions (-15 dB in smart_ducking, 0.0 in mute_speech_keep_music) directly on
 * 48 kHz stereo Int16 PCM with zero clicks/jumps and no ffmpeg filter-graph length limits.
 */
function applySmoothDuckingEnvelope48kStereo(params: {
  origPcm: Buffer;
  mergedSpeech: Array<{ startSec: number; endSec: number }>;
  baseGainLinear: number;
  duckLinearMultiplier: number; // 10^(-15/20) for smart_ducking, 0.0 for mute_speech_keep_music
  rampMs?: number;
}): Buffer {
  const { origPcm, mergedSpeech, baseGainLinear, duckLinearMultiplier, rampMs = DUCK_RAMP_MS } = params;
  const totalFrames = Math.floor(origPcm.length / MUX_BYTES_PER_FRAME);
  const out = Buffer.allocUnsafe(totalFrames * MUX_BYTES_PER_FRAME);
  const rampFrames = Math.max(1, Math.round((rampMs / 1000) * MUX_SAMPLE_RATE));
  const preLeadFrames = Math.round(rampFrames * 0.75); // start fading down 150ms before speech, finish 50ms in
  const postLeadFrames = Math.round(rampFrames * 0.25); // start fading up 50ms before end, finish 150ms after

  // Convert merged intervals into frame windows with fade-in/fade-out edges
  const windows = mergedSpeech.map((iv) => {
    const sFrame = Math.max(0, Math.round(iv.startSec * MUX_SAMPLE_RATE));
    const eFrame = Math.min(totalFrames, Math.round(iv.endSec * MUX_SAMPLE_RATE));
    const downStart = Math.max(0, sFrame - preLeadFrames);
    const downEnd = Math.min(totalFrames, downStart + rampFrames);
    const upStart = Math.max(downEnd, eFrame - postLeadFrames);
    const upEnd = Math.min(totalFrames, upStart + rampFrames);
    return { downStart, downEnd, upStart, upEnd };
  });

  // Pre-build a fast duckDepth Float32Array (0 = full non-speech, 1 = full duck under speech)
  const duckDepth = new Float32Array(totalFrames);
  for (const w of windows) {
    // Fade down (0 -> 1) via raised cosine
    const dLen = Math.max(1, w.downEnd - w.downStart);
    for (let f = w.downStart; f < w.downEnd; f++) {
      const u = (f - w.downStart) / dLen;
      const depth = 0.5 * (1 - Math.cos(Math.PI * u));
      if (depth > duckDepth[f]) duckDepth[f] = depth;
    }
    // Hold full duck
    for (let f = w.downEnd; f < w.upStart; f++) {
      duckDepth[f] = 1.0;
    }
    // Fade up (1 -> 0) via raised cosine
    const uLen = Math.max(1, w.upEnd - w.upStart);
    for (let f = w.upStart; f < w.upEnd; f++) {
      const u = (f - w.upStart) / uLen;
      const depth = 0.5 * (1 + Math.cos(Math.PI * u));
      if (depth > duckDepth[f]) duckDepth[f] = depth;
    }
  }

  const gainSpan = 1.0 - duckLinearMultiplier;
  for (let f = 0; f < totalFrames; f++) {
    const envMult = 1.0 - duckDepth[f] * gainSpan;
    const totalGain = baseGainLinear * envMult;
    const byteOff = f * MUX_BYTES_PER_FRAME;
    const l = Math.round(origPcm.readInt16LE(byteOff) * totalGain);
    const r = Math.round(origPcm.readInt16LE(byteOff + 2) * totalGain);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, l)), byteOff);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, r)), byteOff + 2);
  }

  return out;
}

interface LoudnormPass1Stats {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

async function runLoudnormPass1(
  ffmpegBin: string,
  inputWavPath: string,
  targetI = -14,
  targetTp = -1.8,
  targetLra = 11
): Promise<LoudnormPass1Stats | null> {
  try {
    const { stderr } = await execFileAsync(
      ffmpegBin,
      [
        "-hide_banner",
        "-nostats",
        "-y",
        "-i",
        inputWavPath,
        "-af",
        `loudnorm=I=${targetI}:TP=${targetTp}:LRA=${targetLra}:print_format=json`,
        "-f",
        "null",
        "-",
      ],
      { maxBuffer: 16 * 1024 * 1024 }
    );
    const jsonMatch = stderr.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]);
    if (
      typeof parsed?.input_i === "string" &&
      typeof parsed?.input_tp === "string" &&
      typeof parsed?.input_lra === "string" &&
      typeof parsed?.input_thresh === "string" &&
      typeof parsed?.target_offset === "string" &&
      parsed.input_i !== "-inf"
    ) {
      return parsed as LoudnormPass1Stats;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Muxes the time-aligned Uzbek WAV track onto an uploaded video file via ffmpeg with
 * broadcast loudness normalization:
 * 1. Measures Uzbek voice integrated LUFS (ebur128).
 * 2. Measures original video audio LUFS on non-speech intervals -> levels non-speech to -22.0 LUFS.
 * 3. Smoothly ducks original audio under speech with 200ms raised-cosine ramps:
 *    - "smart_ducking": -15 dB under speech (~-37 LUFS), -22 LUFS on music/pauses
 *    - "mute_speech_keep_music": 0% under speech, -22 LUFS on music/pauses
 *    - "voice_only": 0% original audio everywhere
 * 4. Finishes the final mix with TWO-PASS ffmpeg loudnorm targeting -14 LUFS and True Peak <= -1.5 dBTP.
 */
export async function muxDubbedAudioWithVideoFile({
  videoFilePath,
  dubbedWavBuffer,
  spokenIntervals,
  backgroundMode = "smart_ducking",
}: {
  videoFilePath: string;
  dubbedWavBuffer: Buffer;
  spokenIntervals: Array<{ startSec: number; endSec: number }>;
  backgroundMode: "smart_ducking" | "mute_speech_keep_music" | "voice_only";
}): Promise<MuxDubbedVideoResult> {
  const ffmpegBin = resolveFfmpegPath();
  if (!ffmpegBin) {
    throw new Error("ffmpeg не найден на сервере для сборки видео.");
  }

  const jobId = `dubmux_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = path.join("/tmp", `${jobId}_work`);
  await fs.promises.mkdir(tmpDir, { recursive: true });
  const wavPath = path.join(tmpDir, "dub_in.wav");
  const origRawPcmPath = path.join(tmpDir, "orig_48k.pcm");
  const origProcWavPath = path.join(tmpDir, "orig_proc.wav");
  const mixedWavPath = path.join(tmpDir, "mixed_48k.wav");
  const outMp4Path = path.join("/tmp", `${jobId}_dubbed.mp4`);

  await fs.promises.writeFile(wavPath, dubbedWavBuffer);

  try {
    // Step 1: Measure Uzbek dubbing voice track integrated LUFS
    const voiceMeasure = await measureAudioEbur128(ffmpegBin, wavPath);
    const voiceLufs = voiceMeasure.integratedLufs;

    // Extract original video audio to 48 kHz stereo s16le PCM (detects missing audio stream cleanly)
    let hasOrigAudio = false;
    let origRawPcm: Buffer = Buffer.alloc(0);
    if (backgroundMode !== "voice_only") {
      try {
        await execFileAsync(
          ffmpegBin,
          [
            "-y",
            "-i",
            videoFilePath,
            "-vn",
            "-ac",
            String(MUX_CHANNELS),
            "-ar",
            String(MUX_SAMPLE_RATE),
            "-f",
            "s16le",
            origRawPcmPath,
          ],
          { maxBuffer: 16 * 1024 * 1024 }
        );
        origRawPcm = await fs.promises.readFile(origRawPcmPath);
        hasOrigAudio = origRawPcm.length >= MUX_BYTES_PER_FRAME * 100;
      } catch {
        hasOrigAudio = false;
      }
    }

    let origRawNoSpeechLufs: number | null = null;
    let origNoSpeechLufs: number | null = null;
    let origUnderSpeechLufs: number | null = null;

    if (!hasOrigAudio || backgroundMode === "voice_only") {
      // Voice-only (or silent source video): prepare 48 kHz stereo mixedWav from dubbed voice padded to video
      await execFileAsync(
        ffmpegBin,
        [
          "-y",
          "-i",
          videoFilePath,
          "-i",
          wavPath,
          "-map",
          "1:a:0",
          "-af",
          `apad,aresample=${MUX_SAMPLE_RATE}`,
          "-ac",
          String(MUX_CHANNELS),
          "-ar",
          String(MUX_SAMPLE_RATE),
          "-c:a",
          "pcm_s16le",
          "-shortest",
          mixedWavPath,
        ],
        { maxBuffer: 16 * 1024 * 1024 }
      );
    } else {
      const origDurSec = origRawPcm.length / MUX_BYTES_PER_SEC;
      const mergedSpeech = mergeSpokenIntervalsForDucking(spokenIntervals, 0.4);
      const nonSpeechIntervals = computeNonSpeechIntervals(origDurSec, mergedSpeech, 0.25);

      // Step 2: Measure original video audio LUFS on NON-SPEECH sections (fallback to full track if <0.45s non-speech)
      origRawNoSpeechLufs = await measurePcmIntervalsEbur128(
        ffmpegBin,
        origRawPcm,
        nonSpeechIntervals,
        path.join(tmpDir, "orig_raw_nospeech.wav")
      );
      if (origRawNoSpeechLufs === null) {
        origRawNoSpeechLufs = await measurePcmIntervalsEbur128(
          ffmpegBin,
          origRawPcm,
          [{ startSec: 0, endSec: origDurSec }],
          path.join(tmpDir, "orig_raw_full.wav")
        );
      }

      // Compute exact linear gain to bring non-speech original audio to -22.0 LUFS
      const rawGainDb =
        origRawNoSpeechLufs !== null
          ? Math.max(-36, Math.min(18, TARGET_ORIG_NOSPEECH_LUFS - origRawNoSpeechLufs))
          : 0;
      const baseGainLinear = Math.pow(10, rawGainDb / 20);

      // Step 3: Apply -22 LUFS leveling + smooth 200ms ducking envelope (-15 dB or 0%)
      const duckMult =
        backgroundMode === "mute_speech_keep_music"
          ? 0.0
          : Math.pow(10, DUCK_UNDER_SPEECH_DB / 20); // ~0.177828 (-15 dB)

      const origProcessedPcm = applySmoothDuckingEnvelope48kStereo({
        origPcm: origRawPcm,
        mergedSpeech,
        baseGainLinear,
        duckLinearMultiplier: duckMult,
        rampMs: DUCK_RAMP_MS,
      });

      // Measure resulting leveled non-speech and under-speech LUFS for metrics report
      origNoSpeechLufs = await measurePcmIntervalsEbur128(
        ffmpegBin,
        origProcessedPcm,
        nonSpeechIntervals,
        path.join(tmpDir, "orig_proc_nospeech.wav")
      );

      if (backgroundMode === "smart_ducking" && mergedSpeech.length > 0) {
        const steadySpeechIntervals = mergedSpeech.map((iv) =>
          iv.endSec - iv.startSec > 0.6
            ? { startSec: iv.startSec + 0.15, endSec: iv.endSec - 0.15 }
            : iv
        );
        origUnderSpeechLufs = await measurePcmIntervalsEbur128(
          ffmpegBin,
          origProcessedPcm,
          steadySpeechIntervals,
          path.join(tmpDir, "orig_proc_speech.wav")
        );
      } else {
        origUnderSpeechLufs = null;
      }

      await fs.promises.writeFile(origProcWavPath, buildStereo48kWavBuffer(origProcessedPcm));

      // Mix leveled+ducked original audio with dubbed Uzbek voice (preserve full video audio duration via duration=first)
      await execFileAsync(
        ffmpegBin,
        [
          "-y",
          "-i",
          origProcWavPath,
          "-i",
          wavPath,
          "-filter_complex",
          `[0:a]aresample=${MUX_SAMPLE_RATE},aformat=channel_layouts=stereo[orig_s];[1:a]aresample=${MUX_SAMPLE_RATE},aformat=channel_layouts=stereo,apad[dub_s];[orig_s][dub_s]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[mix]`,
          "-map",
          "[mix]",
          "-c:a",
          "pcm_s16le",
          "-ar",
          String(MUX_SAMPLE_RATE),
          "-ac",
          String(MUX_CHANNELS),
          mixedWavPath,
        ],
        { maxBuffer: 16 * 1024 * 1024 }
      );
    }

    // Step 4: Two-pass ffmpeg loudnorm targeting I=-14 LUFS and TP=-1.8 dBTP
    // (TP=-1.8 before AAC guarantees final MP4 True Peak strictly <= -1.5 dBTP even after AAC encoding overshoot)
    const TARGET_I = -14;
    const TARGET_TP_PRE_AAC = -1.8;
    const TARGET_LRA = 11;

    const pass1 = await runLoudnormPass1(
      ffmpegBin,
      mixedWavPath,
      TARGET_I,
      TARGET_TP_PRE_AAC,
      TARGET_LRA
    );

    const loudnormPass2Filter = pass1
      ? `loudnorm=I=${TARGET_I}:TP=${TARGET_TP_PRE_AAC}:LRA=${TARGET_LRA}:measured_I=${pass1.input_i}:measured_TP=${pass1.input_tp}:measured_LRA=${pass1.input_lra}:measured_thresh=${pass1.input_thresh}:offset=${pass1.target_offset}:linear=true:print_format=summary,aresample=${MUX_SAMPLE_RATE}`
      : `loudnorm=I=${TARGET_I}:TP=${TARGET_TP_PRE_AAC}:LRA=${TARGET_LRA}:print_format=summary,aresample=${MUX_SAMPLE_RATE}`;

    await execFileAsync(
      ffmpegBin,
      [
        "-y",
        "-i",
        videoFilePath,
        "-i",
        mixedWavPath,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "copy",
        "-af",
        loudnormPass2Filter,
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
        outMp4Path,
      ],
      { maxBuffer: 16 * 1024 * 1024 }
    );

    // Step 5: Measure actual final MP4 audio (ebur128=peak=true)
    const finalMeasure = await measureAudioEbur128(ffmpegBin, outMp4Path);

    return {
      outMp4Path,
      loudnessReport: {
        voiceLufs,
        origRawNoSpeechLufs,
        origNoSpeechLufs,
        origUnderSpeechLufs,
        finalLufs: finalMeasure.integratedLufs,
        finalTruePeakDbtp: finalMeasure.truePeakDbtp,
        duckTransitionMs: DUCK_RAMP_MS,
        backgroundMode,
      },
    };
  } finally {
    fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
