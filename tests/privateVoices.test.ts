import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { hidePrivateVoices, isPrivateVoiceId, withoutPrivateVoices } from "../server/privateVoices.ts";
import { storedVoiceIdFor } from "../server/services/tts/ttsService.ts";

const OWNER = "voice_17raj9ewke3g";

test("only shared stored voices are open to everyone", () => {
  for (const id of [OWNER, OWNER.toUpperCase(), ` ${OWNER} `, "Shohrux", "user-replicated", "voice_other1", "voicekey_x"]) {
    assert.equal(isPrivateVoiceId(id), true, id);
  }
  for (const id of ["Charon", "aziza-ai", "voice_din40bswsfcy", undefined]) {
    assert.equal(isPrivateVoiceId(id), false, String(id));
  }
});

test("a private voice is replaced wherever it is named, and nothing else changes", () => {
  const input = {
    text: `shohrux ${OWNER}`,
    speakerName: "Shohrux",
    host1Voice: {
      voiceId: OWNER,
      name: "Shohrux",
      voiceType: "replicated",
      identityVersion: "shokhrukh-replicated-v1",
      baseVoice: "Puck",
      gender: "male",
    },
    speakerVoices: { HOST_2: { id: "shokhrukh", name: "Shohrux" }, HOST_3: { voiceId: "voice_din40bswsfcy" } },
    turns: [{ voiceId: OWNER, text: "Salom" }, { voiceId: "Kore", voiceType: "prebuilt" }],
    audio: Buffer.from("x"),
  };
  const before = structuredClone({ ...input, audio: null });
  const output = withoutPrivateVoices(input);
  assert.deepEqual(output, {
    text: `shohrux ${OWNER}`,
    speakerName: "Shohrux",
    host1Voice: { voiceId: "Charon", name: "Shohrux", voiceType: "prebuilt", baseVoice: "Charon", gender: "male" },
    speakerVoices: { HOST_2: { id: "Charon", name: "Shohrux" }, HOST_3: { voiceId: "voice_din40bswsfcy" } },
    turns: [{ voiceId: "Charon", text: "Salom" }, { voiceId: "Kore", voiceType: "prebuilt" }],
    audio: input.audio,
  });
  assert.deepEqual({ ...input, audio: null }, before);
});

test("users neither send nor receive the owner's voice; an admin does both", async () => {
  process.env.ADMIN_EMAILS = "owner@example.com";
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).userEmail = req.headers["x-email"];
    next();
  });
  app.use(hidePrivateVoices);
  app.post("/", (req, res) => void res.json({ got: req.body.voiceId, voiceId: OWNER }));
  const server = http.createServer(app);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const call = async (email: string) =>
    (
      await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-email": email },
        body: JSON.stringify({ voiceId: OWNER }),
      })
    ).json();
  try {
    assert.deepEqual(await call("user@example.com"), { got: "Charon", voiceId: "Charon" });
    assert.deepEqual(await call("owner@example.com"), { got: OWNER, voiceId: OWNER });
  } finally {
    server.close();
  }
});

test("an unknown clone is refused instead of using the owner's voice", () => {
  assert.throws(() => storedVoiceIdFor("custom-123"));
  assert.equal(storedVoiceIdFor("voice_din40bswsfcy"), "voice_din40bswsfcy");
});
