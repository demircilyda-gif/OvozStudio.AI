import { EndSensitivity, FunctionResponseScheduling, Modality, StartSensitivity } from "@google/genai";

export type LiveLanguage = "uz" | "ru";

export interface LiveConnectOptions {
  model: string;
  systemInstruction: string;
  language: LiveLanguage;
  voiceId: string;
  /** Send the voice as `voice` (clones) instead of `prebuiltVoiceConfig`. */
  useDirectVoiceField: boolean;
  resumeHandle?: string;
  silenceMs: number;
  customVocabulary: string[];
  functionDeclarations?: unknown[];
  /** Leave out everything the call can live without. */
  compat?: boolean;
}

const BASIC_VOICES = ["Charon", "Aoede", "Kore", "Fenrir", "Zephyr", "Puck"];

/** The 2,000+ voice catalog, clones and mid-call context updates came after the Gemini 3 models. */
export function supportsExtendedLive(model: string): boolean {
  return !/^(models\/)?gemini-[23]\./.test(model);
}

/** Older models reject catalog voices, so a rollback has to fall back to a basic one. */
export function voiceForModel(model: string, voiceId: string, isFemale: boolean): string {
  if (supportsExtendedLive(model)) return voiceId;
  const basic = BASIC_VOICES.find((name) => name.toLowerCase() === voiceId.toLowerCase());
  return basic ?? (isFemale ? "Aoede" : "Charon");
}

/**
 * thinkingConfig is left out on purpose: minimal thinking is already the default, and
 * gemini-3.8-live rejects the field, which would break a rollback.
 */
export function buildLiveConnectConfig(opts: LiveConnectOptions): any {
  return {
    responseModalities: [Modality.AUDIO],
    speechConfig: {
      languageCode: opts.language,
      voiceConfig: opts.useDirectVoiceField
        ? { voice: opts.voiceId }
        : { prebuiltVoiceConfig: { voiceName: opts.voiceId } },
    },
    systemInstruction: opts.systemInstruction,
    inputAudioTranscription: opts.compat
      ? {}
      : { languageCodes: [opts.language], customVocabulary: opts.customVocabulary },
    outputAudioTranscription: {},
    contextWindowCompression: { slidingWindow: {} },
    sessionResumption: opts.resumeHandle ? { handle: opts.resumeHandle } : {},
    realtimeInputConfig: {
      automaticActivityDetection: {
        disabled: false,
        prefixPaddingMs: 160,
        silenceDurationMs: opts.silenceMs,
        ...(opts.compat
          ? {}
          : {
              startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
              endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
            }),
      },
    },
    ...(opts.functionDeclarations?.length
      ? { tools: [{ functionDeclarations: opts.functionDeclarations }] }
      : {}),
  };
}

function isRejectedConfig(err: unknown): boolean {
  return /\bcode 1007\b/.test(String((err as any)?.message ?? err));
}

/**
 * Google closes the socket with 1007 when it dislikes the setup. Each variant is tried
 * once; the list being finite is what keeps a rejected call from reconnecting forever.
 */
export async function connectWithVariants<T>(
  opts: LiveConnectOptions,
  isReplicated: boolean,
  connect: (config: any) => Promise<T>
): Promise<T> {
  const variants: Partial<LiveConnectOptions>[] = isReplicated
    ? [{}]
    : [{}, { useDirectVoiceField: !opts.useDirectVoiceField }, { compat: true }];
  let lastError: unknown;
  for (const variant of variants) {
    try {
      return await connect(buildLiveConnectConfig({ ...opts, ...variant }));
    } catch (err) {
      if (!isRejectedConfig(err)) throw err;
      lastError = err;
    }
  }
  throw lastError;
}

/** After a silent tool turn the model must speak; after a spoken one it must not speak twice. */
export function leadResponseScheduling(agentSpokeThisTurn: boolean): FunctionResponseScheduling {
  return agentSpokeThisTurn ? FunctionResponseScheduling.SILENT : FunctionResponseScheduling.WHEN_IDLE;
}

export interface TaxiOrder {
  orderId: string;
  pickupLocation: string;
  destinationLocation?: string;
}

/**
 * Tracks one SuperTaksi call. The call may end only after the caller has heard the
 * confirmation that follows the order, and a corrected address updates the same order.
 */
export class TaxiOrderTracker {
  order: TaxiOrder | null = null;
  private confirmationHeard = false;

  place(pickupLocation: string, destinationLocation?: string): TaxiOrder {
    this.order = {
      orderId: this.order?.orderId ?? `ST-${Math.floor(10000 + Math.random() * 90000)}`,
      pickupLocation,
      destinationLocation,
    };
    this.confirmationHeard = false;
    return this.order;
  }

  agentSpoke(): void {
    if (this.order) this.confirmationHeard = true;
  }

  get awaitingConfirmation(): boolean {
    return this.order !== null && !this.confirmationHeard;
  }

  get canEndCall(): boolean {
    return this.order !== null && this.confirmationHeard;
  }
}
