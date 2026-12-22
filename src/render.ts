// Opens a page in Chrome and gives its HTML once its script has written it, for a site that sends an empty page. The
// browser starts with the first such page, in a profile of its own that is thrown away. All its traffic goes through
// the guarded proxy, and images, films and fonts are not loaded.

import { chromium } from 'playwright-core';
import type { Browser, BrowserContext } from 'playwright-core';
import { BLOCK_MARK, CROSSED_MARK } from './extract.ts';
import { startGuardedProxy } from './guardedProxy.ts';
import { FetchError, USER_AGENT } from './net.ts';

const LOAD_MS = 20_000;
const SETTLE_MS = 10_000;
// A page's own script can keep the browser from ever answering, so past this the browser is stopped.
const PAGE_MS = 40_000;
const NOT_LOADED = new Set(['image', 'media', 'font']);

interface Running {
  browser: Browser;
  context: BrowserContext;
  close: () => void;
}

export class PageRenderer {
  private readonly allowPrivate: boolean;
  private readonly signal?: AbortSignal;
  private readonly pageMs: number;
  private running: Promise<Running> | null = null;

  constructor({ allowPrivate = false, signal, pageMs = PAGE_MS }: { allowPrivate?: boolean; signal?: AbortSignal; pageMs?: number } = {}) {
    this.pageMs = pageMs;
    this.allowPrivate = allowPrivate;
    this.signal = signal;
  }

  private async start(): Promise<Running> {
    const proxy = await startGuardedProxy({ allowPrivate: this.allowPrivate });
    try {
      const browser = await chromium.launch({
        ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
        // The pages are strangers' pages, so they run inside Chrome's own sandbox, which Playwright leaves off.
        chromiumSandbox: true,
        // Chrome leaves this computer's own addresses out of a proxy unless it is told otherwise.
        proxy: { server: proxy.url, bypass: '<-loopback>' },
        args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      });
      const context = await browser.newContext({
        userAgent: `Mozilla/5.0 (compatible; ${USER_AGENT})`, serviceWorkers: 'block', acceptDownloads: false,
      });
      await context.route('**/*', (route) => (
        NOT_LOADED.has(route.request().resourceType()) ? route.abort() : route.continue()));
      return { browser, context, close: proxy.close };
    } catch (error) {
      proxy.close();
      throw new FetchError('This site is written by JavaScript, and Google Chrome could not be started to read it',
        { cause: error });
    }
  }

  async render(url: string): Promise<{ url: string; html: string }> {
    this.signal?.throwIfAborted();
    this.running ??= this.start();
    const running = await this.running;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // The next page starts a browser of its own.
        this.running = null;
        running.close();
        void running.browser.close().catch(() => undefined);
        reject(new FetchError('The page took too long to open in a browser'));
      }, this.pageMs);
    });
    try {
      return await Promise.race([this.open(running.context, url), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async open(context: BrowserContext, url: string): Promise<{ url: string; html: string }> {
    const page = await context.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: LOAD_MS });
      // The page is ready once its text has stopped growing. One that never settles is read as it is.
      await page.waitForFunction(() => {
        const state = window as unknown as { lastLength?: number; since?: number };
        const { length } = document.body.innerText.trim();
        if (length !== state.lastLength) {
          state.lastLength = length;
          state.since = performance.now();
        }
        return length > 0 && performance.now() - state.since! > 800;
      }, undefined, { timeout: SETTLE_MS, polling: 100 }).catch(() => undefined);
      // What a style sheet hides, crosses out or sets apart cannot be seen in the HTML alone, so it is marked.
      await page.evaluate(({ crossedMark, blockMark }) => {
        for (const element of document.body.querySelectorAll('*')) {
          const { display, visibility, textDecorationLine } = getComputedStyle(element);
          if (display === 'none' || visibility === 'hidden') {
            element.setAttribute('hidden', '');
          } else if (!display.startsWith('inline')) {
            element.setAttribute(blockMark, '');
          }
          if (textDecorationLine.includes('line-through')) {
            element.setAttribute(crossedMark, '');
          }
        }
      }, { crossedMark: CROSSED_MARK, blockMark: BLOCK_MARK });
      return { url: page.url(), html: await page.content() };
    } catch (error) {
      throw new FetchError(`The page could not be opened in a browser: ${(error as Error).message.split('\n')[0]}`);
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    const running = await this.running?.catch(() => null);
    await running?.browser.close();
    running?.close();
  }
}
