import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { trustedEmail } from "../server/authUtils.ts";
import { MuxAudioChunkStore } from "../server/services/muxAudioChunkStore.ts";
import {
  findCachedTtsRecord,
  resolveTtsRequest,
  type StoredTtsRecord,
} from "../server/services/tts/ttsService.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ovoz-ownership-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const chunk = (ownerUid: string, index: number) => ({
  uploadId: "upload_12345",
  index,
  total: 2,
  chunkBuffer: Buffer.from([index]),
  ownerUid,
});

let store: MuxAudioChunkStore;
beforeEach(() => {
  store = new MuxAudioChunkStore(path.join(dir, "mux"));
});

test("audio upload: another user can neither add parts nor take the result", async () => {
  await store.saveChunk(chunk("userA", 0));
  await assert.rejects(store.saveChunk(chunk("userB", 1)));
  assert.equal((await store.saveChunk(chunk("userA", 1))).status, "assembled");
  await assert.rejects(store.consumeAssembled("upload_12345", "userB"));
  await assert.rejects(store.consumeAssembled("upload_12345", ""));

  const upload = await store.consumeAssembled("upload_12345", "userA");
  assert.deepEqual([...fs.readFileSync(upload.filePath)], [0, 1]);
  await upload.cleanup();
});

test("audio upload without an owner is rejected", async () => {
  await assert.rejects(store.saveChunk(chunk("", 0)));
});

const request = {
  text: "Salom dunyo",
  voiceId: "user-replicated",
  language: "uz" as const,
  preset: "auto" as const,
  speed: 1,
  ownerUid: "userA",
};

test("TTS cache returns only the owner's recording", () => {
  const file = path.join(dir, "a.wav");
  fs.writeFileSync(file, "x");
  const { cacheKey } = resolveTtsRequest(request);
  const record = { id: "a", ownerUid: "userA", cacheKey, wavPath: file, mp3Path: file } as StoredTtsRecord;
  assert.equal(findCachedTtsRecord({ a: record }, cacheKey, "userA")?.id, "a");
  assert.equal(findCachedTtsRecord({ a: record }, cacheKey, "userB"), undefined);
  assert.equal(findCachedTtsRecord({ a: record }, cacheKey, ""), undefined);
});

test("TTS cache distinguishes voice samples that share one voiceId", () => {
  const key = (voiceSampleAudio: string) =>
    resolveTtsRequest({ ...request, replicatedVoiceConfig: { voiceSampleAudio } }).cacheKey;
  assert.equal(key("sample-1"), key("sample-1"));
  assert.notEqual(key("sample-1"), key("sample-2"));
});

test("an admin email counts only after verification", () => {
  process.env.ADMIN_EMAILS = "owner@example.com";
  assert.equal(trustedEmail({ email: "Owner@example.com", email_verified: false }), undefined);
  assert.equal(trustedEmail({ email: "owner@example.com" }), undefined);
  assert.equal(trustedEmail({ email: "owner@example.com", email_verified: true }), "owner@example.com");
  assert.equal(trustedEmail({ email: "user@example.com", email_verified: false }), "user@example.com");
});
