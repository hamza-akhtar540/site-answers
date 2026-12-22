const $ = (id) => document.getElementById(id);
const make = (tag, text, properties = {}) => Object.assign(document.createElement(tag), { textContent: text }, properties);
const day = (time) => new Date(time).toLocaleDateString('en', { day: 'numeric', month: 'long' });
const count = (number, one, many = `${one}s`) => `${number.toLocaleString('en')} ${number === 1 ? one : many}`;
let current = null;
let lines = '';
let timer;

async function call(path, options) {
  const reply = await fetch(path, options);
  const body = reply.status === 204 ? null : await reply.json();
  if (!reply.ok) throw new Error(body.error);
  return body;
}
function problem(text = '') { $('problem').textContent = text; $('problem').hidden = !text; }

// Runs an action with its button off, and shows why it failed.
async function act(button, work) {
  problem();
  button.disabled = true;
  try { await work(); } catch (error) { problem(error.message); } finally { button.disabled = false; }
}

async function list() {
  const sites = await call('/api/sites');
  $('all').hidden = sites.length < 2;
  $('sites').replaceChildren(...sites.map((site) => {
    const item = make('li', '');
    const button = make('button', new URL(site.address).host + new URL(site.address).pathname.replace(/^\/$/, ''), { type: 'button', onclick: () => open(site.id) });
    if (site.id === current) button.setAttribute('aria-current', 'true');
    item.append(button);
    return item;
  }));
  return sites;
}
function open(id) {
  current = id;
  $('hits').replaceChildren(); $('question').value = ''; $('checked').textContent = ''; $('key').value = '';
  list();
  return show();
}

// The key is public and goes into the owner's own page, so it is added here and never sent to this service, except in the
// address of the preview.
function writeLines() {
  const key = $('key').value.trim();
  const good = /^tpk_[a-z0-9_-]+$/i.test(key);
  $('badKey').hidden = good || !key;
  $('code').textContent = good ? lines.replace(' defer>', ` data-site-key="${key}" defer>`) : lines;
  $('preview').href = `/preview/${current}${good ? `?key=${key}` : ''}`;
}
$('key').oninput = writeLines;

function statusOf(site) {
  if (site.status === 'reading') return site.progress ? `Reading pages: ${site.progress.done} of ${site.progress.found}` : 'Waiting for its turn to be read';
  if (site.error) return `The last reading failed: ${site.error}.${site.indexedAt ? ' The chat still answers from the pages read before.' : ''}`;
  const more = site.truncated ? (site.plan === 'trial' ? ' The rest are read once your site is on.' : ' The site has more pages than are read.') : '';
  return `${count(site.pages, 'page')} read on ${day(site.indexedAt)}.${more}`;
}
function render(site) {
  const reading = site.status === 'reading';
  $('site').hidden = false;
  $('name').textContent = site.name;
  $('status').className = site.error && !reading ? 'bad' : '';
  $('status').textContent = statusOf(site);
  $('progress').hidden = !reading;
  $('progress').max = site.progress?.found ?? 1;
  $('progress').value = site.progress?.done ?? 0;
  $('ready').hidden = !site.indexedAt;
  lines = site.snippet;
  writeLines();
  $('local').hidden = !/^(localhost|127\.)/.test(location.hostname);
  const on = site.plan === 'verified';
  $('onTitle').textContent = on ? 'The chat is on' : 'Open your site';
  $('onText').textContent = on
    ? site.expiresAt
      ? `The two lines were not found the last time. Put them back by ${day(site.expiresAt)}, or this site and its data are deleted.`
      : 'The two lines were found on your site. Its pages are read again every day.'
    : `The chat turns itself on the first time someone opens your site with the lines in it. If that does not happen by ${day(site.expiresAt)}, this trial is deleted.`;
  $('use').hidden = !site.indexedAt;
  const { used, limit, refused } = site.usage;
  $('used').textContent = `${used.toLocaleString('en')} of ${count(limit, 'search', 'searches')} and page reads used.${refused ? ` ${count(refused, 'more was', 'more were')} refused.` : ''}`;
  Object.assign($('meter'), { max: limit, high: limit * 0.9, optimum: 0, value: used });
  $('missedBox').hidden = !site.missed.length;
  $('missed').replaceChildren(...site.missed.map(({ query }) => make('li', query)));
  $('skippedBox').hidden = !site.skipped.length;
  $('skippedBox').firstElementChild.textContent = `${count(site.skipped.length, 'page was', 'pages were')} left out`;
  $('skipped').replaceChildren(...site.skipped.map(({ url, reason }) => make('li', `${url} (${reason})`)));
  $('again').disabled = reading;
}
async function show() {
  clearTimeout(timer);
  const id = current;
  const site = await call(`/api/sites/${id}`);
  if (id !== current) return;
  render(site);
  if (site.status === 'reading') timer = setTimeout(() => show().catch((error) => problem(error.message)), 700);
}

$('add').onsubmit = (event) => {
  event.preventDefault();
  void act(event.submitter, async () => {
    const site = await call('/api/sites', { method: 'POST', body: JSON.stringify({ address: $('address').value }) });
    await open(site.id);
    $('site').scrollIntoView({ block: 'nearest' });
  });
};
$('ask').onsubmit = (event) => {
  event.preventDefault();
  void act(event.submitter, async () => {
    const hits = await call(`/api/sites/${current}/search?q=${encodeURIComponent($('question').value)}`);
    $('hits').replaceChildren(...(hits.length ? hits.map((hit) => {
      const box = make('div', '', { className: 'hit' });
      const title = hit.heading === hit.title ? hit.title : `${hit.title}: ${hit.heading}`;
      box.append(make('a', title, { href: hit.url, target: '_blank', rel: 'noopener' }),
        make('p', hit.text.length > 260 ? `${hit.text.slice(0, 260)}…` : hit.text));
      return box;
    }) : [make('p', 'Nothing on the site matches these words.', { className: 'note' })]));
  });
};
$('copy').onclick = () => act($('copy'), async () => {
  await navigator.clipboard.writeText($('code').textContent);
  $('copy').textContent = 'Copied';
  setTimeout(() => { $('copy').textContent = 'Copy'; }, 1500);
});
$('check').onclick = () => act($('check'), async () => {
  $('checked').textContent = 'Looking at your site…';
  try {
    const { proof } = await call(`/api/sites/${current}/check`, { method: 'POST' });
    $('checked').textContent = { found: 'Found. The chat is on.', missing: 'The lines are not on that page yet.', unreachable: 'Your site could not be opened.' }[proof];
  } catch (error) { $('checked').textContent = ''; throw error; }
  await show();
});
$('again').onclick = () => act($('again'), async () => { await call(`/api/sites/${current}/read`, { method: 'POST' }); await show(); });
$('remove').onclick = () => {
  if (!confirm('Delete this site, its pages and its searches? The chat on your site will stop working.')) return;
  void act($('remove'), async () => {
    clearTimeout(timer);
    await call(`/api/sites/${current}`, { method: 'DELETE' });
    $('site').hidden = true;
    const [next] = await list();
    if (next) await open(next.id);
  });
};
list().then(([first]) => first && open(first.id)).catch((error) => problem(error.message));
