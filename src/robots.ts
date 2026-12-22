// Reads robots.txt as RFC 9309 says: the group that names this crawler, or else the group for everyone, and in it the
// longest rule that matches the path. A tie goes to Allow.

import { USER_AGENT } from './net.ts';

export interface Robots {
  allows: (path: string) => boolean;
  sitemaps: string[];
}

interface Rule {
  allow: boolean;
  path: string;
}

// Matches `*` and a final `$` without a regular expression, since a rule with many stars could make one very slow.
function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(parts[0]!)) {
    return false;
  }
  let at = parts[0]!.length;
  if (parts.length === 1) {
    return !anchored || at === path.length;
  }
  for (const part of parts.slice(1, -1)) {
    const found = path.indexOf(part, at);
    if (found < 0) {
      return false;
    }
    at = found + part.length;
  }
  const last = parts.at(-1)!;
  return anchored ? path.length - last.length >= at && path.endsWith(last) : path.indexOf(last, at) >= 0;
}

export function parseRobots(text: string): Robots {
  const agent = USER_AGENT.split('/')[0]!.toLowerCase();
  const groups = new Map<string, Rule[]>();
  const sitemaps: string[] = [];
  let names: string[] = [];
  let inRules = false;
  for (const line of text.split(/\r?\n/)) {
    const [, field, value] = /^\s*([a-z-]+)\s*:\s*([^#]*)/i.exec(line) ?? [];
    if (!field || value === undefined) {
      continue;
    }
    const key = field.toLowerCase();
    const content = value.trim();
    if (key === 'sitemap') {
      sitemaps.push(content);
    } else if (key === 'user-agent') {
      names = inRules ? [content.toLowerCase()] : [...names, content.toLowerCase()];
      inRules = false;
      for (const name of names) {
        groups.set(name, groups.get(name) ?? []);
      }
    } else if (key === 'allow' || key === 'disallow') {
      inRules = true;
      for (const name of content ? names : []) {
        groups.get(name)!.push({ allow: key === 'allow', path: content });
      }
    }
  }
  const rules = groups.get(agent) ?? groups.get('*') ?? [];
  return {
    sitemaps,
    allows: (path) => {
      const best = rules.filter((rule) => matches(rule.path, path))
        .sort((left, right) => right.path.length - left.path.length || Number(right.allow) - Number(left.allow))[0];
      return best?.allow ?? true;
    },
  };
}
