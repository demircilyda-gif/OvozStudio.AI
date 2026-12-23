import type { MediaPlatform, IngestJobState } from "../types.ts";

export interface AdapterResult {
  success: boolean;
  bytes: number;
  state: IngestJobState;
  error?: string;
  rawDetails?: string;
  isStreamOnly?: boolean;
}

export abstract class BaseMediaAdapter {
  abstract readonly name: string;

  abstract canHandle(url: string, platform: MediaPlatform): boolean;

  abstract fetchMedia(
    url: string,
    destinationPath: string
  ): Promise<AdapterResult>;
}
