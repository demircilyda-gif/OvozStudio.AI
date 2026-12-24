import type { RequestHandler } from "express";
import { isEmailAdmin } from "./authUtils.ts";

/**
 * Stored voices ("voice_...") live in the project's Google account and only an admin can
 * create them. One of them is a clone of the owner's real voice, so other users may use
 * only the voices listed here. Everything else is replaced with a standard voice, which
 * keeps projects saved with a private voice usable.
 */
const SHARED_VOICE_IDS = new Set(["voice_din40bswsfcy", "voice_jobdfz42xizz"]);

export const OWNER_VOICE_ID = "voice_17raj9ewke3g";
export const DEFAULT_VOICE = "Charon";

/** Old names for the owner's clone. */
const OWNER_VOICE_ALIASES = new Set(["user-replicated", "shohrux", "shokhrukh"]);

export function isOwnerVoiceAlias(voiceId: unknown): boolean {
  return typeof voiceId === "string" && OWNER_VOICE_ALIASES.has(voiceId.trim().toLowerCase());
}

function isPrivateStoredId(value: string): boolean {
  if (value.length > 200) return false;
  const id = value.trim().toLowerCase();
  return /^(voice|voicekey)_[a-z0-9_-]+$/.test(id) && !SHARED_VOICE_IDS.has(id);
}

export function isPrivateVoiceId(voiceId: unknown): boolean {
  return typeof voiceId === "string" && (isPrivateStoredId(voiceId) || isOwnerVoiceAlias(voiceId));
}

const VOICE_ID_KEYS = ["voiceId", "id", "voice"];

/**
 * Returns a copy of a JSON value with every private voice replaced by the standard one.
 * Aliases such as "shohrux" are also ordinary names, so they count only where a voice is
 * expected; stored ids count anywhere.
 */
export function withoutPrivateVoices<T>(value: T, inVoiceField = false): T {
  if (typeof value === "string") {
    const isPrivate = isPrivateStoredId(value) || (inVoiceField && isOwnerVoiceAlias(value));
    return (isPrivate ? DEFAULT_VOICE : value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => withoutPrivateVoices(item, inVoiceField)) as T;
  }
  if (!value || typeof value !== "object") return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;

  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(source)) {
    const holdsVoice = /voice/i.test(key) || (inVoiceField && !/name|text/i.test(key));
    result[key] = withoutPrivateVoices(item, holdsVoice);
  }
  // A profile that described the private voice must now describe the standard one.
  if (VOICE_ID_KEYS.some((key) => source[key] !== result[key] && result[key] === DEFAULT_VOICE)) {
    if ("voiceType" in result) result.voiceType = "prebuilt";
    if ("baseVoice" in result) result.baseVoice = DEFAULT_VOICE;
    if ("isCloned" in result) result.isCloned = false;
    delete result.identityVersion;
    delete result.replicatedVoiceConfig;
  }
  return result as T;
}

/** Runs after authentication: other users neither send nor receive private voices. */
export const hidePrivateVoices: RequestHandler = (req, res, next) => {
  if (isEmailAdmin((req as any).userEmail)) return next();
  req.body = withoutPrivateVoices(req.body);
  const json = res.json.bind(res);
  res.json = (body) => json(withoutPrivateVoices(body));
  next();
};
