import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractPage } from '../src/extract.ts';
import { PASSAGE_CHARS, passagesOf } from '../src/passages.ts';
import { parseRobots } from '../src/robots.ts';

test('a page gives the text a visitor reads, under its headings', () => {
  const page = extractPage(`<!doctype html><title>Tab title</title><body><nav>Menu</nav><header>Logo</header>
    <h1>Returns</h1><p>Send it <b>back</b> in 30&nbsp;days.</p><p style="display: none">secret</p><p hidden>secret</p>
    <h2 id="cost"><button>What does it cost?</button></h2><ul><li>Free in France</li></ul>
    <table><tr><th>Zone</th><th>Price</th></tr><tr><td>EU</td><td>5 EUR</td></tr></table>
    <pre>line one\n  line two</pre><button>Buy</button><script>alert(1)</script><a href="/a?x=1#y">A</a>
    <footer>Legal</footer>`, 'https://shop.example/returns');
  assert.equal(page.title, 'Returns');
  assert.deepEqual(page.sections, [
    { heading: 'Returns', anchor: null, blocks: ['Send it back in 30 days.'] },
    { heading: 'What does it cost?', anchor: 'cost',
      blocks: ['- Free in France', 'Zone | Price', 'EU | 5 EUR', 'line one\n  line two', 'A'] },
  ]);
  assert.deepEqual(page.links, ['https://shop.example/a?x=1#y']);
  assert.equal(page.noindex, false);
});

test('main content wins over the frame, and noindex is read', () => {
  const page = extractPage('<meta name="robots" content="NOINDEX"><div>Frame</div><main><p>Body</p></main>', 'https://a.example/x');
  assert.deepEqual(page.sections.flatMap((section) => section.blocks), ['Body']);
  assert.equal(page.noindex, true);
});

test('a breadcrumb above the title joins the introduction', () => {
  const page = extractPage('<main><div>Guides</div><h1 id="t">Theming</h1><p>Set the colours.</p></main>', 'https://a.example/x');
  assert.deepEqual(page.sections, [{ heading: 'Theming', anchor: 't', blocks: ['Guides', 'Set the colours.'] }]);
});

test('a passage keeps every word, stays under the size and links to its section', () => {
  const words = Array.from({ length: 900 }, (_, index) => `word${index}.`).join(' ');
  const passages = passagesOf({ url: 'https://a.example/x', title: 'X',
    sections: [{ heading: 'Part', anchor: 'the part', blocks: ['Short.', words, 'z'.repeat(3000)] }] });
  assert.ok(passages.every(({ text }) => text.length <= PASSAGE_CHARS));
  assert.ok(passages.every(({ url }) => url === 'https://a.example/x#the%20part'));
  const all = passages.map(({ text }) => text).join(' ');
  assert.ok(all.includes('word0.') && all.includes('word450.') && all.includes('word899.'));
  assert.equal(all.replace(/[^z]/g, '').length, 3000);
});

test('robots.txt: the longest rule wins, in the group that names this crawler', () => {
  const robots = parseRobots('User-agent: *\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.php$\n\nSitemap: https://a.example/s.xml');
  assert.deepEqual(['/', '/private/x', '/private/ok/1', '/a.php', '/a.php?x'].map(robots.allows), [true, false, true, false, true]);
  assert.deepEqual(robots.sitemaps, ['https://a.example/s.xml']);
  const named = parseRobots('User-agent: other\nUser-agent: SiteAnswersBot\nDisallow: /\n\nUser-agent: *\nAllow: /');
  assert.equal(named.allows('/x'), false);
  assert.equal(parseRobots('User-agent: *\nDisallow:').allows('/x'), true);
  const started = Date.now();
  parseRobots(`User-agent: *\nDisallow: /${'*a'.repeat(500)}b`).allows(`/${'a'.repeat(5000)}`);
  assert.ok(Date.now() - started < 500);
});
