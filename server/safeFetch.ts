import dns from "node:dns";
import type { LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent, fetch, type Response } from "undici";

/**
 * Downloads from URLs that a user or a third party supplied.
 *
 * The address is checked when the socket connects, not when the URL is parsed, so a
 * public name that resolves to an internal address is refused too. Redirects are
 * followed by hand and every hop goes through the same checks.
 */

/** The URL points somewhere the server must not go. The message is shown to the user. */
export class UnsafeUrlError extends Error {}

export class DownloadLimitError extends Error {}

export interface DownloadOptions {
  maxBytes: number;
  timeoutMs: number;
  headers?: Record<string, string>;
}

export interface DownloadResult {
  ok: boolean;
  status: number;
  statusText: string;
  contentType: string;
  /** Empty unless `ok`. */
  body: Buffer;
}

const MAX_REDIRECTS = 3;
const INTERNAL_ADDRESS = "Xavfsizlik: Ichki tarmoq manzillariga ruxsat berilmaydi.";

const BENCHMARK_V4 = ipaddr.parseCIDR("198.18.0.0/15") as [ipaddr.IPv4, number];
const GLOBAL_V6 = ipaddr.parseCIDR("2000::/3") as [ipaddr.IPv6, number];

export function isPublicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  // process() unwraps IPv4-mapped IPv6, such as ::ffff:7f00:1.
  const ip = ipaddr.process(address);
  if (ip.range() !== "unicast") return false;
  return ip.kind() === "ipv4"
    ? !(ip as ipaddr.IPv4).match(BENCHMARK_V4)
    : (ip as ipaddr.IPv6).match(GLOBAL_V6);
}

type Resolve = (
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void
) => void;

export function createSafeDownloader({
  resolve = dns.lookup as Resolve,
  isAllowedAddress = isPublicAddress,
} = {}) {
  const lookup: LookupFunction = (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "", 0);
      if (!addresses.length || !addresses.every((a) => isAllowedAddress(a.address))) {
        return callback(new UnsafeUrlError(INTERNAL_ADDRESS), "", 0);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
  const dispatcher = new Agent({ connect: { lookup } });

  /** Parses the URL and refuses what can be refused without a DNS query. */
  function parseUrl(url: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new UnsafeUrlError("Noto'g'ri URL formati.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new UnsafeUrlError("Faqat HTTP/HTTPS protokollar qo'llab-quvvatlanadi.");
    }
    // The connector does not call lookup() for a literal IP address.
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (ipaddr.isValid(host) && !isAllowedAddress(host)) {
      throw new UnsafeUrlError(INTERNAL_ADDRESS);
    }
    return parsed;
  }

  /** Throws UnsafeUrlError if the URL is malformed or leads to an internal address. */
  async function assertSafeUrl(url: string): Promise<void> {
    const { hostname } = parseUrl(url);
    if (ipaddr.isValid(hostname.replace(/^\[|\]$/g, ""))) return;
    await new Promise<void>((done, fail) => {
      lookup(hostname, { all: true }, (err) => {
        // A name that does not resolve is not dangerous; the download reports it.
        if (err instanceof UnsafeUrlError) fail(err);
        else done();
      });
    });
  }

  async function download(url: string, options: DownloadOptions): Promise<DownloadResult> {
    const signal = AbortSignal.timeout(options.timeoutMs);
    let current = parseUrl(url);

    for (let hop = 0; ; hop++) {
      let response: Response;
      try {
        response = await fetch(current, {
          dispatcher,
          redirect: "manual",
          headers: options.headers,
          signal,
        });
      } catch (err: any) {
        throw err?.cause instanceof UnsafeUrlError ? err.cause : err;
      }

      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        if (hop >= MAX_REDIRECTS) {
          throw new DownloadLimitError(`Juda ko'p qayta yo'naltirishlar (max ${MAX_REDIRECTS}).`);
        }
        current = parseUrl(new URL(location, current).toString());
        continue;
      }

      const body = response.ok ? await readBody(response, options.maxBytes) : Buffer.alloc(0);
      if (!response.ok) await response.body?.cancel();
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        contentType: response.headers.get("content-type") || "",
        body,
      };
    }
  }

  return { assertSafeUrl, download };
}

async function readBody(response: Response, maxBytes: number): Promise<Buffer> {
  const tooLarge = () =>
    new DownloadLimitError(
      `Fayl hajmi ${Math.round(maxBytes / 1024 / 1024)} MB limitidan oshib ketdi.`
    );
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Content-Length can be missing or false, so count what actually arrives.
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export const { assertSafeUrl, download: safeDownload } = createSafeDownloader();
