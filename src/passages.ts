// Cuts a page into passages a model can quote: about PASSAGE_CHARS each, never across two headings, and cut between
// blocks or sentences. Each passage links to its own section when the page gives the heading an id.

import type { CrawledPage } from './crawl.ts';

export const PASSAGE_CHARS = 1200;

export interface Passage {
  url: string;
  title: string;
  heading: string;
  text: string;
}

function pieces(block: string): string[] {
  if (block.length <= PASSAGE_CHARS) {
    return [block];
  }
  const parts: string[] = [];
  let current = '';
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(block)) {
    for (let at = 0; at < segment.length; at += PASSAGE_CHARS) {
      const piece = segment.slice(at, at + PASSAGE_CHARS);
      if (current && current.length + piece.length > PASSAGE_CHARS) {
        parts.push(current.trim());
        current = '';
      }
      current += piece;
    }
  }
  return current.trim() ? [...parts, current.trim()] : parts;
}

export function passagesOf(page: CrawledPage): Passage[] {
  return page.sections.flatMap(({ heading, anchor, blocks }) => {
    const url = anchor ? `${page.url}#${encodeURIComponent(anchor)}` : page.url;
    const texts: string[] = [];
    for (const piece of blocks.flatMap(pieces)) {
      const last = texts.at(-1);
      if (last !== undefined && last.length + piece.length < PASSAGE_CHARS) {
        texts[texts.length - 1] = `${last}\n${piece}`;
      } else {
        texts.push(piece);
      }
    }
    return texts.map((text) => ({ url, title: page.title, heading, text }));
  });
}

export function pageText(page: CrawledPage): string {
  return page.sections.map(({ heading, blocks }) => [`## ${heading}`, ...blocks].join('\n')).join('\n\n');
}
