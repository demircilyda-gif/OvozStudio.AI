import fs from "node:fs";
import { BaseMediaAdapter, type AdapterResult } from "./baseAdapter.ts";
import type { MediaPlatform } from "../types.ts";
import { safeDownload, UnsafeUrlError } from "../../../safeFetch.ts";

export class DirectUrlAdapter extends BaseMediaAdapter {
  readonly name = "DirectUrlAdapter";

  canHandle(url: string, platform: MediaPlatform): boolean {
    if (platform === "direct") return true;
    return /\.(mp4|webm|mov|m4v|mkv|mp3|wav|m4a|ogg|opus)(\?.*)?$/i.test(url);
  }

  async fetchMedia(url: string, destinationPath: string): Promise<AdapterResult> {
    try {
      const response = await safeDownload(url, {
        maxBytes: 80 * 1024 * 1024,
        timeoutMs: 60_000,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        },
      });

      if (!response.ok) {
        return {
          success: false,
          bytes: 0,
          state: response.status === 404 || response.status === 410 ? "source_unavailable" : "provider_failed",
          error: `To'g'ridan-to'g'ri havola HTTP ${response.status} (${response.statusText}) qaytardi.`,
        };
      }

      const buffer = response.body;

      if (buffer.length < 500) {
        return {
          success: false,
          bytes: buffer.length,
          state: "provider_failed",
          error: "Yuklab olingan fayl hajmi juda kichik (yaroqsiz media).",
        };
      }

      fs.writeFileSync(destinationPath, buffer);
      return {
        success: true,
        bytes: buffer.length,
        state: "media_ready",
      };
    } catch (err: any) {
      if (err instanceof UnsafeUrlError) {
        return { success: false, bytes: 0, state: "source_unavailable", error: err.message };
      }
      return {
        success: false,
        bytes: 0,
        state: "provider_failed",
        error: `Yuklab olishda tarmoq xatoligi: ${err.message}`,
      };
    }
  }
}
