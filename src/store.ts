// Keeps each site, its pages and its search index in one SQLite file. Each site has its own full text table, so one
// site's words never change another's ranking and no search can return another site's pages. A new reading of a site
// replaces the old one in one transaction, so the chat answers from the old pages until the new ones are ready.

import { randomBytes } from 'node:crypto';
import { backup, DatabaseSync } from 'node:sqlite';
import { bareHost } from './crawl.ts';
import type { CrawlResult } from './crawl.ts';
import { pageText, passagesOf } from './passages.ts';
import type { Passage } from './passages.ts';
import { DAY, TRIAL_DAYS } from './plans.ts';
import type { Plan } from './plans.ts';

export interface Site {
  id: string;
  address: string;
  name: string;
  plan: Plan;
  // When the site and all its data are deleted, unless its lines are found on it first.
  expiresAt: string | null;
  status: 'reading' | 'ready' | 'failed';
  error: string | null;
  indexedAt: string | null;
  pages: number;
  passages: number;
  skipped: { url: string; reason: string }[];
  truncated: boolean;
}

interface SiteRow {
  row: number; id: string; address: string; name: string; plan: Plan; owner: string; status: Site['status'];
  error: string | null; indexed_at: string | null; expires_at: string | null; skipped: string; truncated: number;
}

const PASSAGES_PER_PAGE = 2;
const OPENING_CHARS = 100;
const iso = (time: number) => new Date(time).toISOString();
const dayOf = (time: number) => iso(time).slice(0, 10);
const monthOf = (time: number) => `${iso(time).slice(0, 7)}-01`;
const STOP_WORDS = new Set(('a an and are as at be by can could did do does for from had has have how i if in into is it '
  + 'its me my of on or our should so that the their them then there these they this to was we were what when where '
  + 'many much which who why will with would you your').split(' '));
// Scripts written with no space between words. SQLite would index a whole sentence as one word, so each character is
// indexed as its own word and a run of them is searched as a phrase.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;

// A price often stands with no word for it, as in "$100/mo", so a passage that gives an amount of money is indexed under
// the words visitors ask with. A price per period or per unit is what "how much is it" means, so it counts more.
const AMOUNT = /[$€£¥₹]\s?\d|\d\s?(?:[€£¥₹]|(?:USD|EUR|GBP|INR|PKR)\b)/;
const RATE = /[$€£¥₹]\s?\d[\d.,]*\s*(?:\/|per\b|a (?:month|year|week|day)\b)/i;
const priceWords = (text: string) => (RATE.test(text) ? ' price pricing cost '.repeat(3) : AMOUNT.test(text) ? ' price pricing cost ' : '');

const indexed = (text: string) => text.normalize('NFKC').replace(UNSPACED, ' $& ');

// The share of a title's words that the question holds, leaving out words such as "it" and "how". A page called "Site
// key" is about the site key, while others only mention it, so its passages count for more. Every weight from 0.1 to 0.8
// did equally well on eval/tensorpass-docs.json.
const TITLE_WEIGHT = 0.3;
const wordsOf = (text: string) => (text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [])
  .filter((word) => !STOP_WORDS.has(word)).map((word) => word.replace(/(?:ing|ies|es|ed|s)$/, ''));
function titleShare(title: string, asked: Set<string>): number {
  const words = wordsOf(title);
  return words.length ? words.filter((word) => asked.has(word)).length / words.length : 0;
}

// The words of a question as an FTS5 query. Each is quoted, so nothing a visitor types is read as query syntax.
export function matchQuery(question: string): string | null {
  const words = question.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  const kept = words.filter((word) => !STOP_WORDS.has(word));
  const terms = [...new Set(kept.length ? kept : words)].slice(0, 32).flatMap((word) => {
    const characters = word.match(UNSPACED);
    if (!characters) {
      return [`"${word}"`];
    }
    // Pairs of characters find a phrase whose words the page writes in another order.
    const pairs = characters.slice(1).map((character, at) => `"${characters[at]} ${character}"`);
    return pairs.length ? pairs : [`"${characters[0]}"`];
  });
  return terms.length ? terms.join(' OR ') : null;
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file, { timeout: 5000 });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sites (
        row INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, address TEXT NOT NULL, host TEXT NOT NULL,
        owner TEXT NOT NULL, plan TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
        read_at TEXT, indexed_at TEXT, expires_at TEXT, skipped TEXT NOT NULL DEFAULT '[]',
        truncated INTEGER NOT NULL DEFAULT 0, UNIQUE (address, owner)
      );
      CREATE INDEX IF NOT EXISTS sites_owner ON sites(owner);
      CREATE TABLE IF NOT EXISTS usage (
        site INTEGER NOT NULL REFERENCES sites(row), day TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0,
        refused INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (site, day)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS pages (
        site INTEGER NOT NULL REFERENCES sites(row), url TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL,
        PRIMARY KEY (site, url)
      );
      CREATE TABLE IF NOT EXISTS passages (
        row INTEGER PRIMARY KEY, site INTEGER NOT NULL REFERENCES sites(row), page TEXT NOT NULL, url TEXT NOT NULL,
        title TEXT NOT NULL, heading TEXT NOT NULL, text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS passages_site ON passages(site);
      CREATE TABLE IF NOT EXISTS searches (
        site INTEGER NOT NULL REFERENCES sites(row), at TEXT NOT NULL, query TEXT NOT NULL, hits INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS searches_site ON searches(site, at);
    `);
  }

  // A reading that was running when the service stopped will not finish. It is not started again here: if the site itself
  // stopped the service, that would stop it again at each start.
  resetReadings() {
    this.db.exec(`UPDATE sites SET error = 'The service stopped while it read this site',
      status = CASE WHEN indexed_at IS NULL THEN 'failed' ELSE 'ready' END WHERE status = 'reading'`);
  }

  // A copy taken while the service runs.
  async backupTo(file: string) {
    await backup(this.db, file);
  }

  alive(): boolean {
    return this.db.prepare('SELECT 1 AS one').get() !== undefined;
  }

  close() {
    this.db.close();
  }

  private rowOf(id: string): SiteRow | undefined {
    return this.db.prepare('SELECT * FROM sites WHERE id = ?').get(id) as SiteRow | undefined;
  }

  private siteOf(row: SiteRow): Site {
    const count = (table: 'pages' | 'passages') => (
      this.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE site = ?`).get(row.row) as { n: number }).n;
    return {
      id: row.id, address: row.address, name: row.name, plan: row.plan, expiresAt: row.expires_at,
      status: row.status, error: row.error,
      indexedAt: row.indexed_at, pages: count('pages'), passages: count('passages'),
      skipped: JSON.parse(row.skipped) as Site['skipped'], truncated: row.truncated === 1,
    };
  }

  site(id: string): Site | null {
    const row = this.rowOf(id);
    return row ? this.siteOf(row) : null;
  }

  sites(owner?: string): Site[] {
    const rows = owner === undefined ? this.db.prepare('SELECT * FROM sites ORDER BY row DESC').all()
      : this.db.prepare('SELECT * FROM sites WHERE owner = ? ORDER BY row DESC').all(owner);
    return (rows as unknown as SiteRow[]).map((row) => this.siteOf(row));
  }

  owns(owner: string, id: string): boolean {
    return this.rowOf(id)?.owner === owner;
  }

  // The same address keeps its id for the same owner, so the lines they pasted go on working. Another owner who types it
  // gets another id. `owner` is a hash of the key that owner's browser holds; the operator's own sites have none.
  add(address: string, { owner = '', plan = 'demo' as Plan, now = Date.now() } = {}): Site {
    const { hostname, host } = new URL(address);
    const expires = plan === 'trial' ? iso(now + TRIAL_DAYS * DAY) : null;
    this.db.prepare(`INSERT INTO sites (id, address, host, owner, plan, name, status, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, 'reading', ?)
      ON CONFLICT (address, owner) DO UPDATE SET expires_at = CASE WHEN plan = 'trial' THEN excluded.expires_at ELSE expires_at END`)
      .run(randomBytes(9).toString('hex'), address, bareHost(host), owner, plan, bareHost(hostname), expires);
    return this.siteOf(this.db.prepare('SELECT * FROM sites WHERE address = ? AND owner = ?')
      .get(address, owner) as unknown as SiteRow);
  }

  count(plan: Plan): number {
    return (this.db.prepare('SELECT count(*) AS n FROM sites WHERE plan = ?').get(plan) as { n: number }).n;
  }

  markReading(id: string, now = Date.now()) {
    this.db.prepare("UPDATE sites SET status = 'reading', error = NULL, read_at = ? WHERE id = ?").run(iso(now), id);
  }

  // Says no when the host has as many verified sites as it may. The count and the change are one statement, so two
  // checks that end together cannot both take the last place.
  verify(id: string, maxPerHost: number, now = Date.now()): boolean {
    return this.db.prepare(`UPDATE sites SET plan = 'verified', expires_at = NULL, read_at = ? WHERE id = ? AND plan = 'trial'
      AND (SELECT count(*) FROM sites AS other WHERE other.host = sites.host AND other.plan = 'verified') < ?`)
      .run(iso(now), id, maxPerHost).changes === 1;
  }

  // Starts the wait before a site without its lines is deleted, or ends it. A second miss does not start it again.
  setMissing(id: string, since: number | null, until = 0) {
    this.db.prepare(`UPDATE sites SET expires_at = ${since === null ? 'NULL' : 'coalesce(expires_at, ?)'}
      WHERE id = ? AND plan = 'verified'`).run(...(since === null ? [id] : [iso(until), id]));
  }

  expired(now: number): string[] {
    return (this.db.prepare('SELECT id FROM sites WHERE expires_at <= ?').all(iso(now)) as { id: string }[]).map(({ id }) => id);
  }

  dueForReading(before: number, limit: number): string[] {
    return (this.db.prepare(`SELECT id FROM sites WHERE plan = 'verified' AND status <> 'reading'
      AND (read_at IS NULL OR read_at <= ?) ORDER BY read_at LIMIT ?`).all(iso(before), limit) as { id: string }[]).map(({ id }) => id);
  }

  remove(id: string) {
    const site = this.rowOf(id);
    if (site) {
      this.transaction(() => {
        for (const table of ['passages', 'pages', 'searches', 'usage']) {
          this.db.prepare(`DELETE FROM ${table} WHERE site = ?`).run(site.row);
        }
        this.db.exec(`DROP TABLE IF EXISTS search_${site.row}`);
        this.db.prepare('DELETE FROM sites WHERE row = ?').run(site.row);
      });
    }
  }

  private transaction(work: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // Counts one call, unless the site has used its month. The check and the count are one statement, so calls that arrive
  // together, even in two processes, cannot pass the limit.
  take(id: string, limit: number, now = Date.now()): boolean {
    const day = dayOf(now);
    const taken = this.db.prepare(`INSERT INTO usage (site, day, calls) SELECT row, ?, 1 FROM sites WHERE id = ?
      AND (SELECT coalesce(sum(calls), 0) FROM usage WHERE site = sites.row AND day >= ?) < ?
      ON CONFLICT (site, day) DO UPDATE SET calls = calls + 1`).run(day, id, monthOf(now), limit).changes === 1;
    if (!taken) {
      this.db.prepare(`INSERT INTO usage (site, day, refused) SELECT row, ?, 1 FROM sites WHERE id = ?
        ON CONFLICT (site, day) DO UPDATE SET refused = refused + 1`).run(day, id);
    }
    return taken;
  }

  // Takes back a call this service failed to answer. `now` is the time it was counted at, which may be another day.
  giveBack(id: string, now: number) {
    this.db.prepare(`UPDATE usage SET calls = calls - 1 WHERE calls > 0 AND day = ?
      AND site = (SELECT row FROM sites WHERE id = ?)`).run(dayOf(now), id);
  }

  usage(id: string, now = Date.now()): { used: number; refused: number; days: { day: string; calls: number }[] } {
    const days = this.db.prepare(`SELECT day, calls, refused FROM usage WHERE day BETWEEN ? AND ?
      AND site = (SELECT row FROM sites WHERE id = ?) ORDER BY day`).all(monthOf(now), dayOf(now), id) as unknown as { day: string; calls: number; refused: number }[];
    const sum = (key: 'calls' | 'refused') => days.reduce((total, each) => total + each[key], 0);
    return { used: sum('calls'), refused: sum('refused'), days: days.map(({ day, calls }) => ({ day, calls })) };
  }

  forgetSearches(before: number) {
    this.db.prepare('DELETE FROM searches WHERE at < ?').run(iso(before));
  }

  // A failed reading keeps the pages of the one before.
  failReading(id: string, error: string) {
    this.db.prepare(`UPDATE sites SET error = ?, status = CASE WHEN indexed_at IS NULL THEN 'failed' ELSE 'ready' END
      WHERE id = ?`).run(error, id);
  }

  finishReading(id: string, { pages, siteName, skipped, truncated }: CrawlResult) {
    const site = this.rowOf(id);
    if (!site) {
      throw new Error(`No site ${id}`);
    }
    const table = `search_${site.row}`;
    this.transaction(() => {
      this.db.prepare('DELETE FROM passages WHERE site = ?').run(site.row);
      this.db.prepare('DELETE FROM pages WHERE site = ?').run(site.row);
      this.db.exec(`DROP TABLE IF EXISTS ${table};
        CREATE VIRTUAL TABLE ${table} USING fts5(title, heading, text, content='',
          tokenize="porter unicode61 remove_diacritics 2")`);
      const addPage = this.db.prepare('INSERT INTO pages (site, url, title, text) VALUES (?, ?, ?, ?)');
      const addPassage = this.db.prepare(
        'INSERT INTO passages (site, page, url, title, heading, text) VALUES (?, ?, ?, ?, ?, ?)');
      const addWords = this.db.prepare(`INSERT INTO ${table} (rowid, title, heading, text) VALUES (?, ?, ?, ?)`);
      for (const page of pages) {
        addPage.run(site.row, page.url, page.title, pageText(page));
        for (const { url, title, heading, text } of passagesOf(page)) {
          const { lastInsertRowid } = addPassage.run(site.row, page.url, url, title, heading, text);
          addWords.run(lastInsertRowid, indexed(title), indexed(heading), indexed(text) + priceWords(text));
        }
      }
      this.db.prepare(`UPDATE sites SET status = 'ready', error = NULL, name = coalesce(?, name), indexed_at = ?,
        skipped = ?, truncated = ? WHERE row = ?`)
        .run(siteName, new Date().toISOString(), JSON.stringify(skipped), Number(truncated), site.row);
    });
  }

  search(id: string, question: string, limit = 5): Passage[] {
    const site = this.rowOf(id);
    const query = matchQuery(question);
    if (!site?.indexed_at || !query) {
      return [];
    }
    const table = `search_${site.row}`;
    const rows = this.db.prepare(`SELECT p.page, p.url, p.title, p.heading, p.text,
      bm25(${table}, 4.0, 3.0, 1.0) AS score FROM ${table}
      JOIN passages p ON p.row = ${table}.rowid WHERE ${table} MATCH ?
      ORDER BY score LIMIT ?`)
      .all(query, limit * 8) as unknown as (Passage & { page: string; score: number })[];
    // The best score is the lowest: SQLite gives them as negative numbers.
    const asked = new Set(wordsOf(question));
    for (const row of rows) {
      row.score *= 1 + TITLE_WEIGHT * titleShare(row.title, asked);
    }
    rows.sort((left, right) => left.score - right.score);
    // Pages often repeat a section, such as one setup step in every guide. The first copy is enough.
    const openings = new Set<string>();
    const distinct = rows.filter(({ heading, text }) => {
      const opening = `${heading}\n${text.slice(0, OPENING_CHARS)}`;
      return !openings.has(opening) && openings.add(opening);
    });
    // Other pages come before a third passage of one page, which still fills the list on a site of few pages.
    const perPage = new Map<string, number>();
    const further: typeof rows = [];
    const first = distinct.filter((row) => {
      const count = (perPage.get(row.page) ?? 0) + 1;
      perPage.set(row.page, count);
      return count <= PASSAGES_PER_PAGE || (further.push(row), false);
    });
    return [...first, ...further].slice(0, limit).map(({ url, title, heading, text }) => ({ url, title, heading, text }));
  }

  page(id: string, address: string): { url: string; title: string; text: string } | null {
    const site = this.rowOf(id);
    if (!site || !URL.canParse(address, site.address)) {
      return null;
    }
    const url = new URL(address, site.address);
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return (this.db.prepare('SELECT url, title, text FROM pages WHERE site = ? AND url = ?')
      .get(site.row, url.href) as { url: string; title: string; text: string } | undefined) ?? null;
  }

  logSearch(id: string, query: string, hits: number) {
    this.db.prepare(`INSERT INTO searches (site, at, query, hits)
      SELECT row, ?, ?, ? FROM sites WHERE id = ?`).run(new Date().toISOString(), query, hits, id);
  }

  activity(id: string): { searches: number; missed: { query: string; at: string }[] } {
    const row = this.rowOf(id)?.row ?? -1;
    return {
      searches: (this.db.prepare('SELECT count(*) AS n FROM searches WHERE site = ?').get(row) as { n: number }).n,
      missed: this.db.prepare(`SELECT query, max(at) AS at FROM searches WHERE site = ? AND hits = 0
        GROUP BY query ORDER BY at DESC LIMIT 20`).all(row) as unknown as { query: string; at: string }[],
    };
  }
}
