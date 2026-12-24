import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { GoogleGenAI } from "@google/genai";
import { WebSocketServer } from "ws";
import {
  buildLiveConnectConfig,
  connectWithVariants,
  leadResponseScheduling,
  type LiveConnectOptions,
  TaxiOrderTracker,
  voiceForModel,
} from "../server/liveCall.ts";

const OPTIONS: LiveConnectOptions = {
  model: "gemini-live-1",
  systemInstruction: "test",
  language: "uz",
  voiceId: "Charon",
  useDirectVoiceField: false,
  silenceMs: 500,
  customVocabulary: ["Chilonzor"],
};

/** Runs the real SDK against a local server that accepts or rejects each setup message. */
async function connectTo(accepts: (setup: any) => boolean, isReplicated = false, closeCode = 1007) {
  const setups: any[] = [];
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  server.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const { setup } = JSON.parse(raw.toString());
      if (!setup) return;
      setups.push(setup);
      if (accepts(setup)) ws.send(JSON.stringify({ setupComplete: {} }));
      else ws.close(closeCode, "invalid argument");
    });
  });
  await once(server, "listening");
  const ai = new GoogleGenAI({
    apiKey: "test",
    apiVersion: "v1beta",
    httpOptions: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
  });
  let error: unknown;
  try {
    const session = await connectWithVariants(OPTIONS, isReplicated, (config) =>
      ai.live.connect({ model: OPTIONS.model, config, callbacks: { onmessage() {} } })
    );
    session.close();
  } catch (err) {
    error = err;
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  server.close();
  return { setups, error };
}

test("a rejected call stops after three different configs", async () => {
  const { setups, error } = await connectTo(() => false);
  assert.match(String(error), /1007/);
  assert.equal(setups.length, 3);
  assert.equal(new Set(setups.map((setup) => JSON.stringify(setup))).size, 3);
});

test("a rejected clone is not retried, and other failures are not either", async () => {
  assert.equal((await connectTo(() => false, true)).setups.length, 1);
  assert.equal((await connectTo(() => false, false, 1011)).setups.length, 1);
});

test("the second voice format is used when the first is rejected", async () => {
  const { setups, error } = await connectTo((setup) => setup.generationConfig.speechConfig.voiceConfig.voice);
  assert.equal(error, undefined);
  assert.equal(setups.length, 2);
});

test("every config names the language and leaves thinkingConfig out", async () => {
  const { setups } = await connectTo(() => false);
  for (const setup of setups) {
    assert.equal(setup.generationConfig.speechConfig.languageCode, "uz");
    assert.equal(JSON.stringify(setup).includes("thinking"), false);
  }
  assert.equal(buildLiveConnectConfig({ ...OPTIONS, language: "ru" }).speechConfig.languageCode, "ru");
});

test("a rollback to an older model swaps catalog voices for basic ones", () => {
  assert.equal(voiceForModel("gemini-live-1", "Dilnoza", true), "Dilnoza");
  assert.equal(voiceForModel("gemini-4-live", "Dilnoza", true), "Dilnoza");
  assert.equal(voiceForModel("gemini-3.8-live", "Dilnoza", true), "Aoede");
  assert.equal(voiceForModel("gemini-3.8-live", "kore", true), "Kore");
});

test("a taxi call ends only after the confirmation is heard", () => {
  const taxi = new TaxiOrderTracker();
  taxi.agentSpoke();
  assert.equal(taxi.canEndCall, false);
  const { orderId } = taxi.place("Skver");
  assert.equal(taxi.awaitingConfirmation, true);
  assert.equal(taxi.canEndCall, false);
  taxi.agentSpoke();
  assert.equal(taxi.canEndCall, true);

  const corrected = taxi.place("Chorsu");
  assert.deepEqual([corrected.orderId, corrected.pickupLocation], [orderId, "Chorsu"]);
  assert.equal(taxi.canEndCall, false);
});

test("saving a lead never makes the operator repeat itself or go silent", () => {
  assert.equal(leadResponseScheduling(true), "SILENT");
  assert.equal(leadResponseScheduling(false), "WHEN_IDLE");
});
