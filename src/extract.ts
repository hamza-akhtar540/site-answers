// Turns a page's HTML into the text a visitor reads, in blocks under their headings. It parses the page as a browser
// does. Menus, footers, scripts and hidden elements stay out, so the chat cannot quote text nobody sees.

import { parse } from 'parse5';
import type { DefaultTreeAdapterTypes as Tree } from 'parse5';

export interface Section {
  heading: string;
  // The heading's id, so an answer can link to the exact section.
  anchor: string | null;
  blocks: string[];
}

export interface ExtractedPage {
  title: string;
  siteName: string | null;
  sections: Section[];
  links: string[];
  // The email addresses and phone numbers the page links, wherever they stand, since most sites keep them in a footer.
  contacts: string[];
  canonical: string | null;
  noindex: boolean;
}

const SKIPPED = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'math', 'nav', 'aside', 'iframe', 'object', 'video', 'audio',
  'canvas', 'input', 'select', 'textarea', 'button', 'dialog',
]);
const BLOCKS = new Set([
  'address', 'article', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'form',
  'header', 'footer', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tr', 'ul',
]);

const CROSSED_TAGS = new Set(['s', 'del', 'strike']);
// What the page browser (render.ts) marks from the page's styles, which the HTML alone does not say.
export const CROSSED_MARK = 'data-site-answers-crossed';
export const BLOCK_MARK = 'data-site-answers-block';

const isElement = (node: Tree.Node): node is Tree.Element => 'tagName' in node;
const isText = (node: Tree.Node): node is Tree.TextNode => node.nodeName === '#text';
const attribute = (element: Tree.Element, name: string) => element.attrs.find((each) => each.name === name)?.value;
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

function hidden(element: Tree.Element): boolean {
  const state = attribute(element, 'hidden');
  return (state !== undefined && state.toLowerCase() !== 'until-found')
    || attribute(element, 'aria-hidden') === 'true'
    || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attribute(element, 'style') ?? '');
}

// A crossed out price is the one a visitor does not pay, so the text says it is crossed out.
const crossed = (element: Tree.Element) => CROSSED_TAGS.has(element.tagName)
  || attribute(element, CROSSED_MARK) !== undefined
  || /text-decoration[^;]*line-through/i.test(attribute(element, 'style') ?? '');
const isBlock = (element: Tree.Element) => BLOCKS.has(element.tagName) || attribute(element, BLOCK_MARK) !== undefined;

function* elements(root: Tree.ParentNode): Generator<Tree.Element> {
  const waiting: Tree.Node[] = [...root.childNodes].reverse();
  while (waiting.length) {
    const node = waiting.pop()!;
    if (isElement(node)) {
      yield node;
      waiting.push(...[...node.childNodes].reverse());
    }
  }
}

// All the text inside a node, with buttons too when asked: page builders put a FAQ's question in a button.
function plain(node: Tree.Node, buttons = false): string {
  if (isText(node)) {
    return node.value;
  }
  if (!('childNodes' in node) || (isElement(node)
    && (hidden(node) || (SKIPPED.has(node.tagName) && !(buttons && node.tagName === 'button'))))) {
    return '';
  }
  const text = node.childNodes.map((child) => plain(child, buttons)).join('');
  if (!isElement(node)) {
    return text;
  }
  if (crossed(node) && text.trim()) {
    return ` (crossed out: ${oneLine(text)}) `;
  }
  return node.tagName === 'br' || isBlock(node) ? ` ${text} ` : text;
}

function mainOf(all: Tree.Element[], document: Tree.Document): Tree.ParentNode {
  const visible = all.filter((element) => !hidden(element));
  const main = visible.find((element) => element.tagName === 'main' || attribute(element, 'role') === 'main');
  const articles = [...(main ? elements(main) : visible)].filter((element) => element.tagName === 'article');
  // One article is the page's content. Several are a list of posts, so the whole main part is kept.
  return (articles.length === 1 ? articles[0] : main) ?? visible.find((element) => element.tagName === 'body') ?? document;
}

class Writer {
  readonly sections: Section[];
  private line = '';

  constructor(title: string) {
    this.sections = [{ heading: title, anchor: null, blocks: [] }];
  }

  add(text: string) {
    this.line += text;
  }

  end(keepLines = false) {
    const block = keepLines ? this.line.replace(/^\n+|\s+$/g, '') : oneLine(this.line);
    this.line = '';
    if (/[\p{L}\p{N}]/u.test(block)) {
      this.sections.at(-1)!.blocks.push(block);
    }
  }

  start(heading: string, anchor: string | null) {
    this.end();
    const [first] = this.sections;
    if (this.sections.length === 1 && first!.heading === heading) {
      // The page's own title. What stands above it, such as a breadcrumb, joins its introduction, since a passage of
      // one word under a title that matches would rank above the passages that answer.
      first!.anchor = anchor;
      return;
    }
    this.sections.push({ heading, anchor, blocks: [] });
  }
}

function write(node: Tree.Node, writer: Writer, wholeBody: boolean): void {
  if (isText(node)) {
    writer.add(node.value.replace(/\s+/g, ' '));
    return;
  }
  if (!isElement(node)) {
    return;
  }
  const { tagName } = node;
  if (SKIPPED.has(tagName) || hidden(node) || (wholeBody && (tagName === 'header' || tagName === 'footer'))) {
    return;
  }
  if (/^h[1-6]$/.test(tagName)) {
    const heading = oneLine(plain(node)) || oneLine(plain(node, true));
    if (heading) {
      writer.start(heading, attribute(node, 'id') ?? null);
    }
    return;
  }
  if (tagName === 'pre') {
    writer.end();
    writer.add(node.childNodes.map((child) => plain(child)).join(''));
    writer.end(true);
    return;
  }
  if (tagName === 'br') {
    writer.add(' ');
    return;
  }
  const block = isBlock(node);
  if (block) {
    writer.end();
  }
  if (crossed(node)) {
    writer.add(plain(node));
    if (block) {
      writer.end();
    }
    return;
  }
  if (tagName === 'li') {
    writer.add('- ');
  }
  if (tagName === 'tr') {
    const cells = node.childNodes.filter(isElement).map((cell) => oneLine(plain(cell)));
    writer.add(cells.filter(Boolean).join(' | '));
  } else {
    node.childNodes.forEach((child) => write(child, writer, wholeBody));
  }
  if (block) {
    writer.end();
  }
}

function contactsOf(all: Tree.Element[]): string[] {
  const found = all.filter((element) => element.tagName === 'a').flatMap((element) => {
    const [, kind, value] = /^\s*(mailto|tel):([^?]+)/i.exec(attribute(element, 'href') ?? '') ?? [];
    if (!kind || !value) {
      return [];
    }
    try {
      return [`${kind.toLowerCase() === 'tel' ? 'Phone' : 'Email'}: ${decodeURIComponent(value).trim()}`];
    } catch {
      return [];
    }
  });
  return [...new Set(found)];
}

export function extractPage(html: string, address: string): ExtractedPage {
  const document = parse(html);
  const all = [...elements(document)];
  const meta = (name: string) => all.find((element) => element.tagName === 'meta'
    && (attribute(element, 'name') ?? attribute(element, 'property'))?.toLowerCase() === name);
  const main = mainOf(all, document);
  const inMain = isElement(main as Tree.Node) ? [main as Tree.Element, ...elements(main)] : all;
  const h1 = inMain.find((element) => element.tagName === 'h1' && oneLine(plain(element)));
  const titleTag = all.find((element) => element.tagName === 'title');
  const title = oneLine(h1 ? plain(h1) : titleTag ? plain(titleTag) : '') || new URL(address).pathname;

  const writer = new Writer(title);
  const wholeBody = (main as Tree.Element).tagName === 'body';
  main.childNodes.forEach((child) => write(child, writer, wholeBody));
  writer.end();

  const base = all.find((element) => element.tagName === 'base' && attribute(element, 'href'));
  const resolve = (href: string | undefined, from = address) => (href && URL.canParse(href, from)
    ? new URL(href, from).href : null);
  const baseUrl = resolve(base && attribute(base, 'href')) ?? address;
  const canonical = all.find((element) => element.tagName === 'link'
    && attribute(element, 'rel')?.toLowerCase() === 'canonical');
  return {
    title,
    siteName: oneLine(attribute(meta('og:site_name') ?? all[0]!, 'content') ?? '') || null,
    sections: writer.sections.filter((section) => section.blocks.length),
    links: all.filter((element) => element.tagName === 'a')
      .map((element) => resolve(attribute(element, 'href'), baseUrl)).filter((href) => href !== null),
    contacts: contactsOf(all),
    canonical: canonical ? resolve(attribute(canonical, 'href'), baseUrl) : null,
    noindex: /\b(noindex|none)\b/i.test((meta('robots') && attribute(meta('robots')!, 'content')) ?? ''),
  };
}
