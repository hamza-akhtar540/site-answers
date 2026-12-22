// Finds out whether a site has pasted its lines. Only someone who can edit the site can put them there, so this is the
// proof that they own it. Each person who types an address gets an id of their own, so nobody can claim the site for
// someone else, and a claim that is not on the site never holds back the owner's.

import { parse } from 'parse5';
import type { DefaultTreeAdapterTypes as Tree } from 'parse5';
import { scopeOf } from './crawl.ts';
import { fetchPage } from './net.ts';
import { PageRenderer } from './render.ts';

// The chat as an element of the page. The same words in a comment, a text box or an escaped code sample do not count.
export function hasChat(html: string, mcp: string): boolean {
  const waiting: Tree.ChildNode[] = [...parse(html).childNodes];
  while (waiting.length) {
    const node = waiting.pop()!;
    if (!('tagName' in node)) {
      continue;
    }
    if (node.tagName === 'aiconnect-chat' && node.attrs.some(({ name, value }) => name === 'mcp' && value.trim() === mcp)) {
      return true;
    }
    for (const child of node.childNodes) {
      waiting.push(child);
    }
  }
  return false;
}

export type Proof = 'found' | 'missing' | 'unreachable';

// Looks on the page at the site's address, and not elsewhere: on a shared host, another path may be someone else's.
export async function findProof(address: string, mcp: string, options: { allowPrivate?: boolean; signal?: AbortSignal } = {}): Promise<Proof> {
  const { sameSite, inScope } = scopeOf(new URL(address));
  try {
    const reply = await fetchPage(address, { allow: sameSite, ...options });
    if (reply.status !== 200) {
      return 'unreachable';
    }
    if (!inScope(new URL(reply.url))) {
      return 'missing';
    }
    if (hasChat(reply.body, mcp)) {
      return 'found';
    }
    // Some site builders add an owner's code with a script.
    if (!/<script\b/i.test(reply.body)) {
      return 'missing';
    }
    const renderer = new PageRenderer(options);
    try {
      const { url, html } = await renderer.render(reply.url);
      return inScope(new URL(url)) && hasChat(html, mcp) ? 'found' : 'missing';
    } finally {
      await renderer.close();
    }
  } catch {
    return 'unreachable';
  }
}
