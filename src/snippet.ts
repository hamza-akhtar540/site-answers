// The two lines a site owner pastes, and the instructions the visitor's AI gets.

import type { Site } from './store.ts';

const SCRIPT = 'https://cdn.jsdelivr.net/npm/@tensorpass/aiconnect-elements@0.1.26/dist/aiconnect-elements.js';
// The browser refuses the script if it is not this exact file. The preview uses it, because that page is on the address
// that holds the owners' cookies.
const SCRIPT_HASH = 'sha384-SCg1SVznBiNbK8UvT3dPYDv76TsUvvh5MzMH/qAnzrU2/Zs1T1RPc/s0sbkUI2t+';

export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

// An attribute in the quotes its value needs least, so the owner can read the JSON in what they paste.
function attribute(name: string, value: string): string {
  const safe = value.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return safe.includes('"') && !safe.includes("'") ? `${name}='${safe}'` : `${name}="${safe.replace(/"/g, '&quot;')}"`;
}

export const mcpAddress = (service: string, id: string) => `${service}/mcp/${id}`;

const instructions = (site: Site) => `You answer visitors' questions about ${site.name}. Call search_site before you `
  + 'answer, and again with other words when it finds nothing. Answer only from what the tools return, in the '
  + "visitor's language, and link the page each fact comes from. Start with the direct answer, in one to three short "
  + 'sentences. When there are several ways to do something, give the easiest one and offer the others. Write out every '
  + 'step or detail only when the visitor asks for it. When the site does not say, tell the visitor so.';

export function snippet(site: Site, service: string, { siteKey = '', variant = 'popup', pinned = false } = {}): string {
  const attributes: Record<string, string> = {
    variant,
    mcp: mcpAddress(service, site.id),
    heading: `Ask ${site.name}`,
    system: instructions(site),
    'tool-labels': JSON.stringify({ search_site: 'Searching the site', read_page: 'Reading a page' }),
    guards: JSON.stringify({ allowedLinkHosts: [new URL(site.address).hostname] }),
  };
  const written = Object.entries(attributes).map(([name, value]) => attribute(name, value)).join(' ');
  const key = siteKey ? ` ${attribute('data-site-key', siteKey)}` : '';
  const hash = pinned ? ` integrity="${SCRIPT_HASH}" crossorigin="anonymous"` : '';
  return `<script src="${SCRIPT}"${hash}${key} defer></script>\n<aiconnect-chat ${written}></aiconnect-chat>`;
}
