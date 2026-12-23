import type { MediaPlatform } from "./types.ts";

const PLATFORM_DOMAINS: Partial<Record<MediaPlatform, string[]>> = {
  youtube: ["youtube.com", "youtu.be"],
  instagram: ["instagram.com"],
  tiktok: ["tiktok.com"],
  twitter: ["twitter.com", "x.com"],
};

/** Looks at the host only: "http://10.0.0.1/?youtube.com" is not YouTube. */
export function detectMediaPlatform(url: string): MediaPlatform {
  let host: string;
  try {
    host = new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return "direct";
  }
  for (const [platform, domains] of Object.entries(PLATFORM_DOMAINS)) {
    if (domains.some((d) => host === d || host.endsWith(`.${d}`))) {
      return platform as MediaPlatform;
    }
  }
  return "direct";
}
