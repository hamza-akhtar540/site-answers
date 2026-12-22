// The two tools the visitor's AI calls: search the site, and read one of its pages. Both only read. Every address is a
// whole field of the result, which is what AI Connect's answer guard needs before it lets an answer link to it.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Site, Store } from './store.ts';

const PART_CHARS = 6000;
const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

// AI Connect lets an answer give an email address only when a tool returned it as a whole field.
function withEmails<T extends { text: string }>(item: T): T & { emails?: string[] } {
  const emails = [...new Set(item.text.match(/[\w.+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+/gi) ?? [])];
  return emails.length ? { ...item, emails } : item;
}

const reply = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
const refusal = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });

const FAILED = 'The search failed. This is a fault of the service, not of your question. Try once more.';

// `meter` counts a call before the work, and says why when the call may not be made. Its answer is a tool result and not
// a transport error, so the visitor's AI can tell the visitor. A call that fails through a fault here is given back.
export interface Meter {
  take: () => string | null;
  giveBack: () => void;
}

export function siteTools(store: Store, site: Site, meter: Meter): McpServer {
  const metered = (work: () => ReturnType<typeof reply> | ReturnType<typeof refusal>) => {
    if (!site.indexedAt) {
      return refusal('The pages of this site are still being read. Try again in a minute.');
    }
    const refused = meter.take();
    if (refused) {
      return refusal(refused);
    }
    try {
      return work();
    } catch (error) {
      console.error(error);
      meter.giveBack();
      return refusal(FAILED);
    }
  };
  const server = new McpServer({ name: 'site-answers', version: '0.1.0' });
  server.registerTool('search_site', {
    title: 'Search the site',
    description: `Search the pages of ${site.name}. Returns passages as JSON, each with its page title, heading, text `
      + 'and url. An empty list means nothing matched: try again with other words. Link the url of each passage you use.',
    inputSchema: {
      query: z.string().min(1).max(300).describe('Words the site would use, such as "return policy"'),
      limit: z.number().int().min(1).max(8).default(5).describe('How many passages to return'),
    },
    annotations: READ_ONLY,
  }, async ({ query, limit }) => metered(() => {
    const found = store.search(site.id, query, limit);
    store.logSearch(site.id, query, found.length);
    return reply(found.map(withEmails));
  }));
  server.registerTool('read_page', {
    title: 'Read a page of the site',
    description: 'Read the full text of one page, by a url search_site returned. A long page comes in parts: '
      + '`parts` says how many, and `part` asks for the next one.',
    inputSchema: {
      url: z.string().min(1).max(2000).describe('The url of the page'),
      part: z.number().int().min(1).default(1).describe('Which part of a long page to read'),
    },
    annotations: READ_ONLY,
  }, async ({ url, part }) => metered(() => {
    const page = store.page(site.id, url);
    if (!page) {
      return refusal('This site has no such page. Use a url search_site returned.');
    }
    const parts = Math.max(1, Math.ceil(page.text.length / PART_CHARS));
    if (part > parts) {
      return refusal(`This page has ${parts} part${parts === 1 ? '' : 's'}.`);
    }
    const text = page.text.slice((part - 1) * PART_CHARS, part * PART_CHARS);
    return reply(withEmails({ url: page.url, title: page.title, part, parts, text }));
  }));
  return server;
}
