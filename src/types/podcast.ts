export type BaseVoiceModel = 'Charon' | 'Puck' | 'Kore' | 'Fenrir' | 'Zephyr' | 'Aoede';

export type VoiceType = 'replicated' | 'prompted' | 'prebuilt';

export interface VoiceProfile {
  id: string;
  name: string;
  baseVoice: BaseVoiceModel;
  gender?: 'female' | 'male';
  voiceId?: string; // OvozStudio Voice ID (e.g. "voice_17raj9ewke3g", "voice_din40bswsfcy")
  voiceKey?: string; // Client-managed voice key
  voiceType?: VoiceType;
  identityVersion?: string; // e.g. "aziz-m2-v1", "veronika-f1-v1"
  model?: string; // e.g. "gemini-3.8-flash-tts"
  expireTime?: string;
  timbre: string;
  tempo: string;
  pitchLevel: 'Past (Bas)' | 'O\'rta (Bariton)' | 'Baland (Tenor/Soprano)';
  style: string;
  customPersonaPrompt: string;
  isUserCustomVoice: boolean;
  isReplicatedVoice?: boolean;
  sampleAudioBase64?: string;
  sampleAudioUrl?: string;
  consentAudioBase64?: string;
  sampleNotes?: string;
}

export type VoiceLockMode = 'standard' | 'full_speaker_tracks';

// ----------------------------------------------------
// 1. Voiceover & Dubbing Types
// ----------------------------------------------------
export type VoiceoverFormat = 'reels_shorts' | 'commercial_ad' | 'audiobook' | 'video_dubbing';

export type VideoSourceMode = 'file_upload' | 'video_url' | 'script_text';

export interface DubbingTimelineSegment {
  id?: string;
  start: string; // e.g. "00:00"
  end: string;   // e.g. "00:05"
  speaker?: string; // e.g. "Speaker 1"
  originalText: string;
  uzbekText: string;
}

export interface VoiceoverProject {
  id: string;
  title: string;
  format: VoiceoverFormat;
  targetDuration: string; // '15s' | '30s' | '60s' | '3min'
  script: string;
  voiceId: string;
  voiceName: string;
  stylePreset: 'cinematic' | 'energetic_sales' | 'storytelling' | 'documentary' | 'whisper';
  audioBase64?: string;
  srtSubtitles?: string;
  vttSubtitles?: string;
  durationSeconds?: number;
  createdAt: string;
}

export type SoundCueType = 'intro' | 'bed' | 'emotional' | 'stinger' | 'silence' | 'outro';

export interface TurnMusicCue {
  enabled: boolean;
  cueType: SoundCueType;
  soundscape: AmbientSoundscape;
  volumePercent: number; // 0 for silence, 10-25 for bed, 35-50 for intro/stinger/outro
  labelUz?: string;
  labelRu?: string;
  reasoning?: string;
}

export interface AudioSegmentCue {
  id: string;
  turnIndex?: number;
  startTime?: number; // seconds
  endTime?: number;   // seconds
  cueType: SoundCueType;
  soundscape: AmbientSoundscape;
  volumePercent: number;
  labelUz: string;
  labelRu: string;
  reasoning?: string;
}

// ----------------------------------------------------
// 2. Multi-Speaker & Interview Studio Types
// ----------------------------------------------------
export interface DialogueTurn {
  id: string;
  speakerId: 'HOST_1' | 'HOST_2' | string;
  speakerName: string;
  speakerGender?: 'female' | 'male';
  voiceId?: string;
  voiceType?: VoiceType;
  identityVersion?: string;
  baseVoice?: string;
  text: string;
  originalText?: string;
  originalTextRu?: string;
  intonationRu?: string;
  visualContext?: string;
  sceneTitle?: string;
  speechStyle?: string;
  pace?: 'slow' | 'normal' | 'fast';
  timecode?: string;
  startSec?: number;
  endSec?: number;
  durationSec?: number;
  chapter?: string;
  emotion?: 'excited' | 'thoughtful' | 'skeptical' | 'humorous' | 'neutral' | string;
  audioBase64?: string;
  durationSeconds?: number;
  startTime?: number;
  endTime?: number;
  fitStepApplied?: string;
  originalDurationSec?: number;
  dubbedDurationSec?: number;
  atempoApplied?: number;
  rephraseAttempts?: number;
  syncStatus?: 'ok' | 'adjusted' | 'overflow';
  qa?: 'ok' | 'retried' | 'failed';
  qaReason?: string;
  slicingMethod?: string;
  generationMode?: 'mode_a' | 'mode_b' | 'voice_lock';
  lufsBefore?: number | null;
  lufsAfter?: number | null;
  sentStyle?: string;
  sentText?: string;
  shiftedStartBySec?: number;
  needsShorten?: boolean;
  subBlockIndex?: number;
  gapAfterSec?: number;
  targetSyllables?: number;
  maxSyllables?: number;
  actualSyllables?: number;
  validationNotes?: string;
  nonSpeechEvents?: string[];
  musicCue?: TurnMusicCue;
  /** Warning flag («🎧 послушать») when >= 2 of 3 acoustic metrics deviate from speaker median. Never sets qa='failed'. */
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
  /** Seconds by which Uzbek clip finishes earlier than the Russian time window (>0 means shorter than window). */
  endedEarlierBySec?: number;
}

export interface MuxLoudnessReport {
  voiceLufs: number | null;
  origRawNoSpeechLufs: number | null;
  origNoSpeechLufs: number | null;
  origUnderSpeechLufs: number | null;
  finalLufs: number | null;
  finalTruePeakDbtp: number | null;
  duckTransitionMs: number;
  backgroundMode: 'smart_ducking' | 'mute_speech_keep_music' | 'voice_only';
}

export interface MultiSpeakerProject {
  id: string;
  title: string;
  topic: string;
  category: string;
  host1: {
    name: string;
    role: string;
    voiceProfile: VoiceProfile;
  };
  host2: {
    name: string;
    role: string;
    voiceProfile: VoiceProfile;
  };
  turns: DialogueTurn[];
  masterAudioBase64?: string;
  totalDurationSeconds?: number;
  cues?: AudioSegmentCue[];
  createdAt: string;
}

// ----------------------------------------------------
// 3. Live Voice AI Agent Types
// ----------------------------------------------------
export type AgentPersonaType = 
  | 'supertaxi_ivr'        // SuperTaksi IVR Dispetcheri (15-20s, O'zbekcha)
  | 'tashkent_real_estate' // Toshkent Ko'chmas Mulk Eksperti (Rieltor)
  | 'live_cohost'          // Podkast Hamkor-boshlovchisi
  | 'caller_in_air'        // Efirga qo'ng'iroq qiluvchi muxlis
  | 'exclusive_mentor'     // Eksklyuziv ekspert / Mentor
  | 'business_consultant'; // Biznes va audio-marketing bo'yicha assistent

export interface TaxiOrderCard {
  orderId: string;
  pickupLocation: string;
  landmark?: string;
  destinationLocation?: string;
  callDurationSec: number;
  estimatedCostUsd: string;
  estimatedCostUzs: string;
  status: 'listening' | 'clarifying' | 'driver_assigned';
  timestamp: string;
}

export interface MatchedProperty {
  id: string;
  title: string;
  district: string;
  price: string;
  area: string;
  rooms: string;
  roi?: string;
  badge?: string;
  developer?: string;
}

export interface RealEstateLeadCard {
  clientIntent: 'buy' | 'rent' | 'sell' | 'invest';
  district?: string;
  budgetRange?: string;
  propertyType?: 'novostroyka' | 'vtorichka' | 'commercial' | 'cottage';
  roomsCount?: string;
  urgency?: 'immediate' | 'this_month' | 'exploring';
  paymentMethod?: 'cash' | 'mortgage' | 'installments';
  leadTemperature?: 'hot' | 'warm' | 'cold';
  clientName?: string;
  preferredContactTime?: string;
  keyNotes?: string;
  nextStep?: string;
  offTopicAttempts?: number;
  clarificationsCount?: number;
  callSummary?: string;
  matchedProperties?: MatchedProperty[];
}

export interface AgentPersonaConfig {
  id: AgentPersonaType;
  titleUz: string;
  titleRu: string;
  descriptionUz: string;
  promptSystem: string;
  suggestedVoice: string; // e.g. "Charon", "Puck", or replicated voice
  suggestedAvatar: string;
  greetingUz: string;
}

export interface AgentCallMessage {
  id: string;
  sender: 'user' | 'agent';
  text: string;
  audioBase64?: string;
  timestamp: string;
}

export interface AgentCallSession {
  id: string;
  persona: AgentPersonaType;
  status: 'idle' | 'calling' | 'connected' | 'ended';
  topic: string;
  messages: AgentCallMessage[];
  durationSeconds: number;
}

export type LiveCallLanguage = 'uz' | 'ru';

export interface LiveCatalogVoice {
  id: string;
  displayName: string;
  description?: string;
  gender?: string;
  languageCode?: string;
  accent?: string;
  pitch?: string;
}

// ----------------------------------------------------
// 4. Exclusive Hub & Cover Art Types
// ----------------------------------------------------
export interface ExclusiveEpisode {
  id: string;
  title: string;
  tier: 'free' | 'vip' | 'masterclass';
  description: string;
  coverSvg?: string;
  audioBase64?: string;
  durationSeconds?: number;
  tags: string[];
  createdAt: string;
}

export interface PodcastTopic {
  id: string;
  titleUz: string;
  titleRu: string;
  descriptionUz: string;
  sampleScriptUz: string;
}

export interface PodcastCategory {
  id: string;
  nameUz: string;
  nameRu: string;
  taglineUz: string;
  iconName: string;
  badgeUz: string;
  colorTheme: {
    bg: string;
    text: string;
    border: string;
    accent: string;
  };
  topics: PodcastTopic[];
  suggestedVoice: string;
  suggestedTimbre: string;
  suggestedTempo: string;
  suggestedStyle: string;
  ambientSound: AmbientSoundscape;
}

export type AmbientSoundscape = 
  | 'none'
  | 'dutor-acoustic'
  | 'oriental-ney'
  | 'lofi-beats'
  | 'calm-piano'
  | 'comedy-jingle'
  | 'tech-ambient'
  | 'cinematic-dark'
  | 'business-uplifting'
  | 'midnight-jazz'
  | 'epic-orchestral'
  | 'nature-ambient'
  | 'deep-focus'
  | 'synthwave-retro'
  | 'news-broadcast'
  | 'acoustic-guitar';

export interface GeneratedPodcast {
  id: string;
  title: string;
  category: string;
  script: string;
  voiceName: string;
  baseVoice: string;
  voiceId?: string;
  timbre: string;
  tempo: string;
  style: string;
  ambientSound: AmbientSoundscape;
  ambientVolume: number; // 0 to 100
  durationSeconds: number;
  cues?: AudioSegmentCue[];
  rawAudioWavBase64: string;
  mixedAudioWavBase64?: string;
  createdAt: string;
}

export interface TranscriptLine {
  id: string;
  sender?: 'user' | 'agent';
  speaker?: 'agent' | 'user';
  text: string;
  timestamp?: string;
}

