// The service over HTTP: the page where an owner types an address, the API behind it, a preview of the chat, and one MCP
// server per site at /mcp/<id>. A browser reaches a site's MCP server from this service's own pages, and from the site
// itself once the site's lines were found on it.

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { siteAddress } from './crawl.ts';
import type { CrawlOptions } from './crawl.ts';
import { CALLS_PER_VISITOR_DAY, DAY, HOUR, MAX_TRIALS, PLANS } from './plans.ts';
import type { Limits, Plan } from './plans.ts';
import { rateLimit } from './rateLimit.ts';
import { Busy, Readings } from './readings.ts';
import { escapeHtml, mcpAddress, snippet } from './snippet.ts';
import type { Site, Store } from './store.ts';
import { siteTools } from './tools.ts';
import type { Meter } from './tools.ts';
import { visitorOf } from './visitor.ts';

const MAX_BODY_BYTES = 16_384;
const SWEEP_MS = 60_000;
const OWNER_SECONDS = 365 * 24 * 60 * 60;
const TIMINGS = 1000;

const file = (path: string, type: string) => ({ type, body: readFileSync(new URL(`../${path}`, import.meta.url)) });
const FILES: Record<string, { type: string; body: Buffer }> = {
  '/': file('public/index.html', 'text/html; charset=utf-8'),
  '/app.js': file('public/app.js', 'text/javascript; charset=utf-8'),
  '/app.css': file('public/app.css', 'text/css; charset=utf-8'),
  '/assets/style.css': file('site/assets/style.css', 'text/css; charset=utf-8'),
  '/assets/schibsted-grotesk.woff2': file('site/assets/schibsted-grotesk.woff2', 'font/woff2'),
  '/robots.txt': { type: 'text/plain; charset=utf-8', body: Buffer.from('User-agent: *\nDisallow: /api/\nDisallow: /mcp/\nDisallow: /preview/\n') },
};
const APP_POLICY = "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
// The chat connects to the AI service its visitor picks, so the preview cannot list the addresses it may reach.
const PREVIEW_POLICY = "object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    .end(JSON.stringify(value));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw new Refusal(413, 'The request is too large');
    }
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Refusal(400, 'The request is not valid JSON');
  }
}

// The site's own origins: its host with and without www.
export function originsOf(address: string): string[] {
  const { protocol, host } = new URL(address);
  const bare = host.replace(/^www\./, '');
  return [`${protocol}//${bare}`, `${protocol}//www.${bare}`];
}

const previewPage = (site: Site, service: string, siteKey: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Preview: ${escapeHtml(site.name)}</title><link rel="stylesheet" href="/assets/style.css"><link rel="stylesheet" href="/app.css"></head>
<body><main class="wrap app"><h1>${escapeHtml(site.name)}</h1>
<p class="lead">This chat answers from ${site.pages} pages of ${escapeHtml(site.address)}, on your own AI account.</p>
<p class="note">A preview by Site Answers, an independent project. It is not run by ${escapeHtml(site.name)}.</p>
${snippet(site, service, { variant: 'inline', siteKey, pinned: true })}
</main></body></html>`;

export interface ServiceOptions {
  store: Store;
  port?: number;
  // The address to listen on. Only this computer can reach the default.
  listenOn?: string;
  // The address people use, when it is not this computer's own.
  publicUrl?: string;
  clientIpHeader?: string;
  crawlOptions?: CrawlOptions;
  plans?: Record<Plan, Limits>;
  siteCallsPerMinute?: number;
  log?: (entry: Record<string, unknown>) => void;
}

export async function startService(options: ServiceOptions) {
  const { store, port = 0, listenOn = '127.0.0.1', publicUrl, clientIpHeader, crawlOptions, plans = PLANS, siteCallsPerMinute = 1200, log } = options;
  const started = Date.now();
  let service = '';
  const readings = new Readings({ store, mcpOf: (id) => mcpAddress(service, id), crawlOptions, plans });

  const requestLimit = rateLimit(600);
  const visitorLimit = rateLimit(120);
  const siteLimit = rateLimit(siteCallsPerMinute);
  const visitorDay = rateLimit(CALLS_PER_VISITOR_DAY, { windowMs: DAY, maxKeys: 200_000 });
  const newSiteLimit = rateLimit(10, { windowMs: HOUR });
  const checkLimit = rateLimit(6);
  const autoCheckLimit = rateLimit(2);

  // How long recent tool requests took, and how many failed, since the service started.
  const timings: number[] = [];
  let toolRequests = 0;
  let faults = 0;

  function meterFor(site: Site, visitor: string): Meter {
    let at = 0;
    return {
      take: () => {
        at = Date.now();
        if (!visitorDay(`${site.id} ${visitor}`)) {
          return `This visitor has used their searches for today. Tell them they can look at ${site.address} directly.`;
        }
        return store.take(site.id, plans[site.plan].callsPerMonth, at) ? null
          : `This chat has used its searches for this month. Tell the visitor they can look at ${site.address} directly.`;
      },
      giveBack: () => store.giveBack(site.id, at),
    };
  }

  const found = (id: string): Site => {
    const site = store.site(id);
    if (!site) {
      throw new Refusal(404, 'No such site');
    }
    return site;
  };

  // A site's own page may use its tools once its lines were found there. The first visit after the owner pastes them
  // starts that check, so the owner has nothing more to do.
  async function mayUse(site: Site, origin: string): Promise<boolean> {
    if (origin === service) {
      return true;
    }
    if (!originsOf(site.address).includes(origin) || site.plan === 'demo') {
      return false;
    }
    return site.plan === 'verified'
      || (autoCheckLimit(site.id) && await readings.check(site).catch(() => 'missing') === 'found');
  }

  async function mcp(request: IncomingMessage, response: ServerResponse, id: string, visitor: string) {
    let site = found(id);
    const { origin } = request.headers;
    if (origin) {
      if (!await mayUse(site, origin)) {
        throw new Refusal(403, 'This origin may not use this site\'s tools');
      }
      site = found(id);
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
      response.setHeader('Access-Control-Expose-Headers', 'mcp-session-id, retry-after');
    }
    if (request.method === 'OPTIONS') {
      const asked = request.headers['access-control-request-headers'];
      response.writeHead(204, {
        'Access-Control-Allow-Methods': 'POST', 'Access-Control-Max-Age': '600',
        ...(asked ? { 'Access-Control-Allow-Headers': asked } : {}),
      }).end();
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST, OPTIONS');
      throw new Refusal(405, 'Use POST');
    }
    if (!visitorLimit(`${site.id} ${visitor}`) || !siteLimit(site.id)) {
      response.setHeader('Retry-After', '60');
      throw new Refusal(429, 'Too many requests, try again in a minute');
    }
    const body = await readJson(request);
    // A list of calls in one request would pass the limits above as one. The protocol dropped lists in 2025.
    if (Array.isArray(body)) {
      throw new Refusal(400, 'Send one message at a time');
    }
    const server = siteTools(store, site, meterFor(site, visitor));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport as Parameters<typeof server.connect>[0]);
    await transport.handleRequest(request, response, body);
  }

  // There are no accounts. A browser that adds a site gets a random key in a cookie scripts cannot read, and the
  // database holds only the key's hash.
  const cookieName = () => (service.startsWith('https:') ? '__Host-owner' : 'owner');
  function ownerOf(request: IncomingMessage): string | null {
    const key = request.headers.cookie?.split(/;\s*/).find((each) => each.startsWith(`${cookieName()}=`))?.split('=')[1];
    return key && /^[\w-]{43}$/.test(key) ? createHash('sha256').update(key).digest('hex') : null;
  }
  function newOwner(response: ServerResponse): string {
    const key = randomBytes(32).toString('base64url');
    response.setHeader('Set-Cookie', `${cookieName()}=${key}; Path=/; Max-Age=${OWNER_SECONDS}; HttpOnly; SameSite=Strict${service.startsWith('https:') ? '; Secure' : ''}`);
    return createHash('sha256').update(key).digest('hex');
  }

  async function addSite(request: IncomingMessage, response: ServerResponse, visitor: string): Promise<Site> {
    const { address } = (await readJson(request) ?? {}) as { address?: unknown };
    if (typeof address !== 'string' || !address.trim() || address.length > 2000) {
      throw new Refusal(400, 'Type a website address');
    }
    let parsed: URL;
    try {
      parsed = siteAddress(address);
    } catch {
      throw new Refusal(400, 'That is not a website address');
    }
    const known = ownerOf(request);
    const mine = known ? store.sites(known).find((each) => each.address === parsed.href) : undefined;
    if (mine && readings.progress(mine.id)) {
      return mine;
    }
    if (!newSiteLimit(visitor)) {
      throw new Refusal(429, 'You have read many sites in the last hour. Try again later.');
    }
    if (!mine && store.count('trial') >= MAX_TRIALS) {
      throw new Refusal(503, 'The service is full right now. Try again tomorrow.');
    }
    readings.checkRoom(parsed.href);
    const { id } = store.add(parsed.href, { owner: known ?? newOwner(response), plan: 'trial' });
    readings.add(id);
    return found(id);
  }

  const seenByOwner = (site: Site) => {
    const { used, refused, days } = store.usage(site.id);
    return {
      ...site, progress: readings.progress(site.id), ...store.activity(site.id), snippet: snippet(site, service),
      usage: { used, refused, days, limit: plans[site.plan].callsPerMonth },
    };
  };

  async function api(request: IncomingMessage, response: ServerResponse, url: URL, visitor: string) {
    const [, , , id, action = ''] = url.pathname.split('/');
    const { method, headers: { origin } } = request;
    if (method !== 'GET' && origin && origin !== service) {
      throw new Refusal(403, 'Only this service\'s own page may do that');
    }
    const owner = ownerOf(request);
    if (!id) {
      if (method === 'GET') {
        sendJson(response, 200, owner ? store.sites(owner) : []);
      } else if (method === 'POST') {
        sendJson(response, 202, await addSite(request, response, visitor));
      } else {
        throw new Refusal(405, 'Method not allowed');
      }
      return;
    }
    // Someone else's site gets the same answer as one that does not exist.
    if (!owner || !store.owns(owner, id)) {
      throw new Refusal(404, 'No such site');
    }
    const site = found(id);
    switch (`${method} ${action}`) {
      case 'GET ':
        sendJson(response, 200, seenByOwner(site));
        break;
      case 'GET search':
        sendJson(response, 200, store.search(id, (url.searchParams.get('q') ?? '').slice(0, 300)));
        break;
      case 'POST check':
        if (!checkLimit(owner)) {
          throw new Refusal(429, 'Try again in a minute');
        }
        sendJson(response, 200, { proof: await readings.check(site), ...seenByOwner(found(id)) });
        break;
      case 'POST read':
        if (!newSiteLimit(visitor)) {
          throw new Refusal(429, 'You have read many sites in the last hour. Try again later.');
        }
        readings.checkRoom(site.address);
        readings.add(id);
        sendJson(response, 202, seenByOwner(found(id)));
        break;
      case 'DELETE ':
        readings.remove(id);
        response.writeHead(204).end();
        break;
      default:
        throw new Refusal(405, 'Method not allowed');
    }
  }

  function health() {
    const sorted = [...timings].sort((left, right) => left - right);
    const share = (part: number) => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]! * 10) / 10 : null;
    return {
      ok: store.alive(), upSeconds: Math.round((Date.now() - started) / 1000), readings: readings.size,
      toolRequests, faults, recentMs: { half: share(0.5), most: share(0.95) },
    };
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = URL.canParse(request.url ?? '/', service) ? new URL(request.url ?? '/', service) : null;
    if (!url) {
      throw new Refusal(400, 'Bad address');
    }
    // Asked from inside the container, under another host name.
    if (url.pathname === '/healthz') {
      sendJson(response, 200, health());
      return;
    }
    // A page that points its own domain at this computer would otherwise read the answers as its own.
    const { host } = request.headers;
    if (host !== new URL(service).host && (publicUrl || host !== `127.0.0.1:${new URL(service).port}`)) {
      throw new Refusal(421, 'Unknown host');
    }
    const visitor = visitorOf(request, clientIpHeader);
    if (!requestLimit(visitor)) {
      response.setHeader('Retry-After', '60');
      throw new Refusal(429, 'Too many requests, try again in a minute');
    }
    const [, first, id = ''] = url.pathname.split('/');
    const known = Object.hasOwn(FILES, url.pathname) ? FILES[url.pathname] : undefined;
    if (first === 'mcp') {
      await mcp(request, response, id, visitor);
    } else if (url.pathname === '/api/sites' || url.pathname.startsWith('/api/sites/')) {
      await api(request, response, url, visitor);
    } else if (request.method !== 'GET' && request.method !== 'HEAD') {
      throw new Refusal(405, 'Method not allowed');
    } else if (first === 'preview') {
      const page = previewPage(found(id), service, url.searchParams.get('key') ?? '');
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8', 'content-security-policy': PREVIEW_POLICY, 'x-robots-tag': 'noindex',
      }).end(page);
    } else if (known) {
      response.writeHead(200, {
        'content-type': known.type, 'content-security-policy': APP_POLICY,
        'cache-control': known.type === 'font/woff2' ? 'public, max-age=86400' : 'no-cache',
      }).end(known.body);
    } else {
      throw new Refusal(404, 'Not found');
    }
  }

  const server: Server = createServer({ requestTimeout: 15_000 }, (request, response) => {
    const at = performance.now();
    const isTool = request.method === 'POST' && request.url?.startsWith('/mcp/');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (service.startsWith('https:')) {
      response.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }
    response.on('close', () => {
      const ms = Math.round((performance.now() - at) * 10) / 10;
      if (isTool) {
        toolRequests += 1;
        timings.push(ms);
        if (timings.length > TIMINGS) {
          timings.shift();
        }
      }
      // No address, no question and no site: only the first part of the path.
      log?.({ at: new Date().toISOString(), method: request.method, path: `/${(request.url ?? '').split(/[/?]/)[1] ?? ''}`, status: response.statusCode, ms });
    });
    handle(request, response).catch((error: unknown) => {
      const status = error instanceof Refusal ? error.status : error instanceof Busy ? 429 : 500;
      if (status === 500) {
        faults += 1;
        console.error(error);
      }
      if (response.headersSent) {
        response.destroy();
      } else {
        sendJson(response, status, { error: status === 500 ? 'Something went wrong' : (error as Error).message });
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, listenOn, resolve);
  });
  service = publicUrl ? new URL(publicUrl).origin : `http://localhost:${(server.address() as AddressInfo).port}`;
  store.resetReadings();
  const sweeping = setInterval(() => {
    try {
      readings.sweep();
    } catch (error) {
      faults += 1;
      console.error(error);
    }
  }, SWEEP_MS);
  return {
    url: service,
    readings,
    close: async () => {
      clearInterval(sweeping);
      const closed = new Promise<void>((resolve) => { server.close(() => resolve()); });
      await readings.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
