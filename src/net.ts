// Fetches a public web page and nothing else. Anyone can type an address into this service, so every request is
// checked: http or https on its usual port, to a public address, with a cap on time, size and redirects. The address
// is checked inside the socket's own DNS lookup, so a name cannot pass the check and then resolve somewhere else.

import { lookup as dnsLookup } from 'node:dns';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

export const USER_AGENT = 'SiteAnswersBot/0.1';
const MAX_BYTES = 5_000_000;
const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;

const privateV4 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) {
  privateV4.addSubnet(net, prefix, 'ipv4');
}
// Only 2000::/3 is public. Inside it, these ranges are reserved or carry an IPv4 address that would go unchecked.
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
const reservedV6 = new BlockList();
for (const [net, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  reservedV6.addSubnet(net, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return !privateV4.check(address, 'ipv4');
  }
  return family === 6 && publicV6.check(address, 'ipv6') && !reservedV6.check(address, 'ipv6');
}

export class FetchError extends Error {}

export interface FetchOptions {
  // Whether the page may be read, asked again for each redirect.
  allow?: (url: URL) => boolean;
  signal?: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
  // For this project's own tests, whose site runs on this computer.
  allowPrivate?: boolean;
}

export interface FetchedPage {
  url: string;
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function checkUrl(url: URL, allowPrivate: boolean): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError(`Only http and https addresses can be read, not ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new FetchError('An address with a user name or a password cannot be read');
  }
  if (allowPrivate) {
    return;
  }
  if (url.port) {
    throw new FetchError('Only the usual web ports can be read');
  }
  // A literal address is never looked up, so it is checked here.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) {
    throw new FetchError('This address is not on the public internet');
  }
}

type LookupCallback = (error: Error | null, address: string | LookupAddress[], family?: number) => void;

export function publicLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) {
      callback(new FetchError(`${hostname} was not found`), []);
      return;
    }
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      callback(new FetchError(`${hostname} is not on the public internet`), []);
      return;
    }
    if (options.all) {
      callback(null, addresses);
    } else {
      callback(null, addresses[0]!.address, addresses[0]!.family);
    }
  });
}

function open(url: URL, signal: AbortSignal, allowPrivate: boolean): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const request = send(url, {
      signal,
      ...(allowPrivate ? {} : { lookup: publicLookup as never }),
      headers: {
        'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8',
        'accept-encoding': 'gzip, br, deflate',
      },
    }, resolve);
    request.on('error', reject);
    request.end();
  });
}

function decoded(response: IncomingMessage): Readable {
  const decoders: Record<string, () => NodeJS.ReadWriteStream> = {
    gzip: createGunzip, 'x-gzip': createGunzip, br: createBrotliDecompress, deflate: createInflate,
  };
  const decoder = decoders[response.headers['content-encoding']?.trim().toLowerCase() ?? '']?.();
  if (!decoder) {
    return response;
  }
  response.on('error', (error) => (decoder as unknown as Readable).destroy(error));
  return response.pipe(decoder) as unknown as Readable;
}

// The size is counted after decompression, so a small file cannot unpack into a huge one.
async function readBody(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of decoded(response)) {
      size += (chunk as Buffer).length;
      if (size > maxBytes) {
        throw new FetchError(`The page is larger than ${Math.round(maxBytes / 1_000_000)} MB`);
      }
      chunks.push(chunk as Buffer);
    }
  } finally {
    response.destroy();
  }
  return Buffer.concat(chunks);
}

function textOf(body: Buffer, contentType = ''): string {
  const declared = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]
    ?? /<meta[^>]{0,200}charset\s*=\s*["']?([\w-]+)/i.exec(body.subarray(0, 2048).toString('latin1'))?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(declared).decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}

export async function fetchPage(address: string, options: FetchOptions = {}): Promise<FetchedPage> {
  const { allow, allowPrivate = false, maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS } = options;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let url = new URL(address);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      checkUrl(url, allowPrivate);
      if (allow && !allow(url)) {
        throw new FetchError(`${url.href} is outside this site`);
      }
      const response = await open(url, signal, allowPrivate);
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.destroy();
        url = new URL(response.headers.location, url);
        continue;
      }
      const body = await readBody(response, maxBytes);
      return { url: url.href, status, headers: response.headers, body: textOf(body, response.headers['content-type']) };
    }
  } catch (error) {
    if (timeout.aborted && !options.signal?.aborted) {
      throw new FetchError(`${url.hostname} took too long to answer`);
    }
    throw error;
  }
  throw new FetchError('Too many redirects');
}
