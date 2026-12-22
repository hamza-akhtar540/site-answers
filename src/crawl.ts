// Collects a site's public pages. It reads the addresses in the site's sitemap, or follows the site's links when it
// has none. It stays on one site, and under the address's own path when it has one, such as /docs. It obeys
// robots.txt and noindex, and reads a few pages at a time.

import { createHash } from 'node:crypto';
import { extractPage } from './extract.ts';
import type { ExtractedPage, Section } from './extract.ts';
import { FetchError, fetchPage } from './net.ts';
import type { FetchedPage, FetchOptions } from './net.ts';
import { PageRenderer } from './render.ts';
import { parseRobots } from './robots.ts';
import type { Robots } from './robots.ts';

export interface CrawledPage {
  url: string;
  title: string;
  sections: Section[];
}

export interface CrawlResult {
  siteName: string | null;
  pages: CrawledPage[];
  skipped: { url: string; reason: string }[];
  // Whether the site has more pages than the limit.
  truncated: boolean;
}

export interface CrawlOptions {
  maxPages?: number;
  concurrency?: number;
  delayMs?: number;
  // When to stop. What was read by then is kept.
  maxMs?: number;
  allowPrivate?: boolean;
  signal?: AbortSignal;
  onProgress?: (done: number, found: number) => void;
}

const MAX_SITEMAPS = 50;
// The most addresses kept from one site, far above the pages read, so a huge list cannot fill the memory.
const MAX_ADDRESSES = 20_000;
// A page with less text than this, and a script, is opened in a browser: its script may write the rest.
const FEW_CHARS = 200;
const NOT_PAGES = /\.(?:avif|bmp|css|csv|docx?|gif|gz|ico|jpe?g|js|json|mjs|mov|mp3|mp4|md|pdf|png|pptx?|rss|svg|txt|webm|webp|woff2?|xlsx?|xml|zip)$/i;
// A line on more than this share of the pages is part of the site's frame, such as "Copy page" or "Was this helpful?".
const FRAME_SHARE = 0.5;
const FRAME_MIN_PAGES = 5;
const FRAME_CHARS = 200;

export const bareHost = (host: string) => host.replace(/^www\./, '');

// The address as the site means it: https unless the owner typed http, with no query, fragment or final slash.
export function siteAddress(input: string): URL {
  const typed = input.trim();
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError('Type a website address, such as https://example.com');
  }
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url;
}

function pageKey(address: string): string {
  const url = new URL(address);
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) {
    if (/^(utm_|fbclid|gclid|ref$)/i.test(name)) {
      url.searchParams.delete(name);
    }
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.href;
}

function locations(xml: string): string[] {
  return [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/gi)]
    .map((match) => match[1]!.replace(/&amp;/g, '&')).filter((address) => URL.canParse(address));
}

const textLength = (page: ExtractedPage) => page.sections.flatMap((section) => section.blocks).join('').length;

type Read = (url: string, options?: FetchOptions) => Promise<FetchedPage>;

async function sitemapPages(seeds: string[], read: Read, deadline: number): Promise<string[]> {
  const waiting = [...seeds];
  const seen = new Set<string>();
  const pages: string[] = [];
  while (waiting.length && seen.size < MAX_SITEMAPS && pages.length < MAX_ADDRESSES && Date.now() < deadline) {
    const address = waiting.shift()!;
    if (seen.has(address)) {
      continue;
    }
    seen.add(address);
    const reply = await read(address, { maxBytes: 20_000_000 }).catch(() => null);
    if (reply?.status !== 200) {
      continue;
    }
    const list = /<sitemapindex\b/i.test(reply.body) ? waiting : pages;
    locations(reply.body).slice(0, MAX_ADDRESSES).forEach((found) => list.push(found));
  }
  return pages;
}

function withoutFrame(pages: CrawledPage[]): CrawledPage[] {
  if (pages.length < FRAME_MIN_PAGES) {
    return pages;
  }
  const counts = new Map<string, number>();
  for (const page of pages) {
    for (const block of new Set(page.sections.flatMap((section) => section.blocks))) {
      counts.set(block, (counts.get(block) ?? 0) + 1);
    }
  }
  const frame = (block: string) => block.length < FRAME_CHARS && counts.get(block)! > pages.length * FRAME_SHARE;
  return pages.map((page) => ({
    ...page,
    sections: page.sections.map((section) => ({ ...section, blocks: section.blocks.filter((block) => !frame(block)) }))
      .filter((section) => section.blocks.length),
  }));
}

// What belongs to an address: its host with and without www, and its path and below when it has one.
export function scopeOf(start: URL) {
  const prefix = start.pathname === '/' ? '' : start.pathname;
  const sameSite = (url: URL) => bareHost(url.host) === bareHost(start.host);
  const inScope = (url: URL) => sameSite(url)
    && (!prefix || url.pathname === prefix || url.pathname.startsWith(`${prefix}/`));
  return { sameSite, inScope };
}

export async function crawl(address: string, options: CrawlOptions = {}): Promise<CrawlResult> {
  const { maxPages = 300, concurrency = 3, delayMs = 150, maxMs = Infinity, allowPrivate, signal, onProgress } = options;
  const deadline = Date.now() + maxMs;
  const start = siteAddress(address);
  const { sameSite, inScope } = scopeOf(start);
  const read: Read = (url, more) => fetchPage(url, { allow: sameSite, allowPrivate, signal, ...more });

  const robotsReply = await read(new URL('/robots.txt', start).href).catch(() => null);
  const robots: Robots = parseRobots(robotsReply?.status === 200 ? robotsReply.body : '');
  const listed = await sitemapPages([...robots.sitemaps, new URL('/sitemap.xml', start).href]
    .filter((url) => URL.canParse(url)), read, deadline);

  const queue: string[] = [];
  const known = new Set<string>();
  const add = (candidate: string) => {
    const url = new URL(candidate);
    const key = pageKey(candidate);
    if (inScope(url) && !NOT_PAGES.test(url.pathname) && !known.has(key) && known.size < MAX_ADDRESSES) {
      known.add(key);
      queue.push(key);
    }
  };
  add(start.href);
  listed.forEach(add);
  const follow = queue.length <= 1;

  const pages = new Map<string, CrawledPage>();
  const contents = new Set<string>();
  const skipped: CrawlResult['skipped'] = [];
  let siteName: string | null = null;
  const contacts = new Map<string, number>();
  let taken = 0;
  let done = 0;
  let firstError: unknown;
  const renderer = new PageRenderer({ allowPrivate, signal });

  async function readOne(url: string): Promise<string | null> {
    const { pathname, search } = new URL(url);
    if (!robots.allows(pathname + search)) {
      return 'robots.txt';
    }
    const reply = await read(url);
    if (reply.status !== 200) {
      return `answered ${reply.status}`;
    }
    if (!/html/i.test(reply.headers['content-type'] ?? 'text/html')) {
      return 'not a web page';
    }
    if (!inScope(new URL(reply.url))) {
      return 'moved outside this address';
    }
    let page = extractPage(reply.body, reply.url);
    let address = reply.url;
    if (textLength(page) < FEW_CHARS && /<script\b/i.test(reply.body)) {
      const rendered = await renderer.render(reply.url);
      if (!inScope(new URL(rendered.url))) {
        return 'moved outside this address';
      }
      page = extractPage(rendered.html, rendered.url);
      address = rendered.url;
    }
    if (follow) {
      page.links.forEach(add);
    }
    if (page.noindex || /\b(noindex|none)\b/i.test(String(reply.headers['x-robots-tag'] ?? ''))) {
      return 'noindex';
    }
    siteName ??= page.siteName;
    page.contacts.forEach((contact) => contacts.set(contact, (contacts.get(contact) ?? 0) + 1));
    const canonical = page.canonical && inScope(new URL(page.canonical)) ? page.canonical : address;
    const key = pageKey(canonical);
    const hash = createHash('sha256').update(JSON.stringify(page.sections)).digest('hex');
    if (!page.sections.length) {
      return 'no text';
    }
    if (pages.has(key) || contents.has(hash)) {
      return 'same as another page';
    }
    contents.add(hash);
    pages.set(key, { url: key, title: page.title, sections: page.sections });
    return null;
  }

  let active = 0;
  async function worker(): Promise<void> {
    while (taken < maxPages && Date.now() < deadline) {
      signal?.throwIfAborted();
      const url = queue.shift();
      if (!url) {
        // Another worker may still find links, so this one waits for it.
        if (!active) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        continue;
      }
      taken += 1;
      active += 1;
      try {
        const reason = await readOne(url);
        if (reason) {
          skipped.push({ url, reason });
        }
      } catch (error) {
        firstError ??= error;
        skipped.push({ url, reason: error instanceof Error ? error.message : String(error) });
      } finally {
        active -= 1;
        done += 1;
        onProgress?.(done, Math.min(known.size, maxPages));
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  try {
    await Promise.all(Array.from({ length: concurrency }, worker));
  } finally {
    await renderer.close();
  }
  signal?.throwIfAborted();
  if (!pages.size) {
    throw firstError ?? new FetchError(`No page to read at ${start.href}${skipped[0] ? ` (${skipped[0].reason})` : ''}`);
  }
  // The site's own contacts are on most of its pages. One that a single page names, such as a seller's, is not taken.
  const own = [...contacts].filter(([, count]) => count > pages.size * FRAME_SHARE).map(([contact]) => contact);
  const home = pages.get(pageKey(start.href));
  if (home && own.length) {
    home.sections.push({ heading: 'Contact us', anchor: null, blocks: own });
  }
  const sorted = [...pages.values()].sort((left, right) => (left.url < right.url ? -1 : 1));
  return { siteName, pages: withoutFrame(sorted), skipped, truncated: queue.length > 0 };
}
