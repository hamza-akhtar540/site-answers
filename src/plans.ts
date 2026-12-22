// What a site may use. A trial is a site someone typed: it can be tried here, and nowhere else. It becomes verified once
// its lines are found on the site itself. A demo is a site this service's operator added, to be tried here only.

export type Plan = 'trial' | 'verified' | 'demo';

export interface Limits {
  pages: number;
  // How long a reading may take. What was read by then is kept.
  readingMs: number;
  // Searches and page reads in a calendar month, UTC.
  callsPerMonth: number;
}

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export const PLANS: Record<Plan, Limits> = {
  trial: { pages: 25, readingMs: 2 * 60_000, callsPerMonth: 100 },
  verified: { pages: 300, readingMs: 10 * 60_000, callsPerMonth: 5000 },
  demo: { pages: 300, readingMs: 10 * 60_000, callsPerMonth: 5000 },
};

export const TRIAL_DAYS = 7;
// A verified site whose lines are gone is kept this long, in case the owner puts them back.
export const MISSING_DAYS = 7;
export const REREAD_MS = DAY;
export const SEARCH_LOG_DAYS = 30;
export const MAX_TRIALS = 500;
export const MAX_VERIFIED_PER_HOST = 5;
// One visitor's share of a site's month, so one person cannot use it all in a day.
export const CALLS_PER_VISITOR_DAY = 200;
