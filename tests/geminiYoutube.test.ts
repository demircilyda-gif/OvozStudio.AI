import assert from "node:assert/strict";
import { test } from "node:test";
import { GeminiYouTubeAdapter } from "../server/services/mediaIngest/adapters/geminiYoutubeAdapter.ts";

const url = "https://www.youtube.com/watch?v=abcdefghijk";
const clientReturning = (text: string, requests: any[] = []) =>
  ({
    models: {
      generateContent: async (request: any) => {
        requests.push(request);
        return { text };
      },
    },
  }) as any;

test("the YouTube video itself is attached, not only named in the prompt", async () => {
  const requests: any[] = [];
  const segments = [{ start: "00:01", end: "00:03", originalText: "Hi", uzbekText: "Salom" }];
  const result = await new GeminiYouTubeAdapter().analyzeYouTubeVideo(
    url,
    clientReturning(JSON.stringify({ hasSpeech: true, segments }), requests)
  );
  assert.equal(requests[0].contents[0].parts[0].fileData.fileUri, url);
  assert.equal(result.segments[0].originalText, "Hi");
});

test("a cut-off answer is a failure, not a partial transcript", async () => {
  const result = await new GeminiYouTubeAdapter().analyzeYouTubeVideo(url, clientReturning('{"segments":[{'));
  assert.equal(result.success, false);
  assert.deepEqual(result.segments, []);
});
