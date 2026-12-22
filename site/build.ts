// Writes the project's own website into docs/, the folder GitHub Pages serves. Each file in site/pages is a page's
// content, and the header, menu and footer are added here. site/chat.html, when there is one, holds the two lines
// Site Answers gives for this site, and goes on every page.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const here = (path: string) => new URL(path, import.meta.url);
const MENU = [
  ['index.html', 'Home'], ['how-it-works.html', 'How it works'], ['add-to-your-site.html', 'Add it to your site'],
  ['limits-and-privacy.html', 'Limits and privacy'], ['questions.html', 'Questions'],
] as const;
const chat = existsSync(here('./chat.html')) ? readFileSync(here('./chat.html'), 'utf8') : '';

rmSync(here('../docs/'), { recursive: true, force: true });
mkdirSync(here('../docs/'));
cpSync(here('./assets/'), here('../docs/assets/'), { recursive: true });
writeFileSync(here('../docs/.nojekyll'), '');
for (const [file] of MENU) {
  const source = readFileSync(here(`./pages/${file}`), 'utf8');
  const note = (name: string) => new RegExp(`<!-- ${name}: (.*) -->\n`).exec(source)![1]!;
  const menu = MENU.map(([href, name]) => (
    `<li><a href="${href}"${href === file ? ' aria-current="page"' : ''}>${name}</a></li>`)).join('\n        ');
  writeFileSync(here(`../docs/${file}`), `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${note('title')}</title>
  <meta name="description" content="${note('description')}">
  <meta property="og:site_name" content="Site Answers">
  <meta property="og:title" content="${note('title')}">
  <meta property="og:description" content="${note('description')}">
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath fill='%23ffe352' d='M0 0h16v16H0z'/%3E%3Cpath stroke='%23142038' stroke-width='2' d='M3 5h10M3 8h10M3 11h6'/%3E%3C/svg%3E">
  <link rel="stylesheet" href="assets/style.css">
</head>
<body>
  <a class="skip" href="#content">Skip to content</a>
  <header class="wrap top">
    <a class="brand" href="index.html">Site<span>Answers</span></a>
    <nav aria-label="Main">
      <ul>
        ${menu}
      </ul>
    </nav>
  </header>
  <main id="content" class="wrap">
${source.replace(/<!-- (title|description): .* -->\n/g, '')}  </main>
  <footer class="wrap"><p>An independent project by <a href="https://github.com/hamza-akhtar540">Hamza Akhtar</a>, built with <a href="https://github.com/tensorpass/aiconnect">AI Connect</a>. Not affiliated with TensorPass.</p></footer>
${chat}</body>
</html>
`);
}
console.log(`Wrote ${MENU.length} pages to docs/`);
