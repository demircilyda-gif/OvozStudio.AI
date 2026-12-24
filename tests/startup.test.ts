import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { after, before, test } from "node:test";

// Runs the real production entry point, so `npm run build` has to be done first.
let child: ChildProcess;
let base = "";
let output = "";

async function freePort(): Promise<number> {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as net.AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port) };
  for (const key of ["NODE_ENV", "API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "CUSTOM_GEMINI_API_KEY"]) {
    delete env[key];
  }
  child = spawn(process.execPath, ["start.mjs"], { env });
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      if ((await fetch(`${base}/api/health/live`)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Server did not start:\n${output}`);
});

after(() => {
  child?.kill("SIGKILL");
});

test("readiness is 503 without Google credentials", async () => {
  const res = await fetch(`${base}/api/health/ready`);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.ready, false);
  assert.equal(body.checks.firestore, "fail");
});

test("serves the built client and not the Vite dev server", async () => {
  const html = await (await fetch(base)).text();
  assert.match(html, /<div id="root">/);
  assert.doesNotMatch(html, /@vite\/client/);
  const source = await (await fetch(`${base}/server.ts`)).text();
  assert.doesNotMatch(source, /createReadinessProbe/);
});

test("the API requires authorization", async () => {
  assert.equal((await fetch(`${base}/api/voices`)).status, 401);
});

test("SIGTERM stops the server with exit code 0", async () => {
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
});
