import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createSafeDownloader, isPublicAddress, UnsafeUrlError } from "../server/safeFetch.ts";
import { YtDlpAdapter } from "../server/services/mediaIngest/adapters/ytdlpAdapter.ts";
import { detectMediaPlatform } from "../server/services/mediaIngest/platform.ts";

let hits: string[] = [];
let port = 0;
const server = http.createServer((req, res) => {
  hits.push(req.url!);
  if (req.url === "/to-internal") {
    res.writeHead(302, { location: `http://127.0.0.1:${port}/secret` }).end();
  } else if (req.url === "/loop") {
    res.writeHead(302, { location: "/loop" }).end();
  } else if (req.url === "/stream") {
    // No Content-Length.
    res.write(Buffer.alloc(3000));
    res.end(Buffer.alloc(3000));
  } else {
    res.end("hello");
  }
});
before(async () => {
  await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
  port = (server.address() as AddressInfo).port;
});
after(() => server.close());

// Stands in for DNS: every name resolves to the given address.
const dnsTo = (address: string) => (_host: string, _opts: unknown, cb: any) =>
  cb(null, [{ address, family: 4 }]);
const limits = { maxBytes: 5000, timeoutMs: 3000 };

test("internal, reserved and mapped addresses are not public", () => {
  for (const ip of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "198.18.0.1", "0.0.0.0", "224.0.0.1", "240.0.0.1", "::1", "::", "fd00::1", "fe80::1",
    "::ffff:7f00:1", "::ffff:10.0.0.1", "::7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "nonsense",
  ]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test("links to internal addresses are refused without a request", async () => {
  const { assertSafeUrl, download } = createSafeDownloader({ resolve: dnsTo("127.0.0.1") });
  hits = [];
  for (const url of [
    `http://127.0.0.1:${port}/x.mp4`,
    `http://2130706433:${port}/x.mp4`,
    `http://0x7f.1:${port}/x.mp4`,
    `http://[::ffff:127.0.0.1]:${port}/x.mp4`,
    `http://100.64.0.1/x.mp4`,
    `http://169.254.169.254/computeMetadata/v1/`,
    `http://localtest.me:${port}/x.mp4`,
    "file:///etc/passwd",
    "--exec",
  ]) {
    await assert.rejects(assertSafeUrl(url), UnsafeUrlError, url);
    await assert.rejects(download(url, limits), UnsafeUrlError, url);
  }
  assert.deepEqual(hits, []);
});

test("a redirect to an internal address is refused", async () => {
  // 127.0.0.2 plays the public server here.
  const { download } = createSafeDownloader({
    resolve: dnsTo("127.0.0.2"),
    isAllowedAddress: (ip) => ip === "127.0.0.2",
  });
  hits = [];
  const ok = await download(`http://public.example:${port}/page`, limits);
  assert.equal(ok.body.toString(), "hello");
  await assert.rejects(download(`http://public.example:${port}/to-internal`, limits), UnsafeUrlError);
  assert.deepEqual(hits, ["/page", "/to-internal"]);
  await assert.rejects(download(`http://public.example:${port}/loop`, limits), /max 3/);
  await assert.rejects(download(`http://public.example:${port}/stream`, limits), /limit/);
});

test("yt-dlp only receives links whose host is a known platform", async () => {
  assert.equal(detectMediaPlatform("https://www.youtube.com/watch?v=abc"), "youtube");
  assert.equal(detectMediaPlatform("https://vm.tiktok.com/abc"), "tiktok");
  assert.equal(detectMediaPlatform("https://netflix.com/title"), "direct");
  hits = [];
  for (const url of [
    `http://127.0.0.1:${port}/?youtube.com`,
    `http://youtube.com.evil.example:${port}/`,
    "--exec=id youtube.com",
  ]) {
    assert.equal(detectMediaPlatform(url), "direct", url);
    const result = await new YtDlpAdapter().fetchMedia(url, "/tmp/never-written.mp4");
    assert.equal(result.state, "source_unavailable");
  }
  assert.deepEqual(hits, []);
});
