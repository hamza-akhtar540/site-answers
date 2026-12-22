# Site Answers

Paste a website's address and get an [AI Connect](https://github.com/tensorpass/aiconnect) chat that answers from that site's pages.

AI Connect's script can be pasted into any site, but the chat then [reads none of the site's data](https://tensorpass.app/docs/without-code) unless a developer sets up an MCP server. This project runs that server for the owner. It is meant for sites that cannot host one, such as those built with Wix, Webflow, Squarespace or plain HTML.

**Try it:** [add a site](https://129-80-123-90.sslip.io), or [ask TensorPass's docs](https://129-80-123-90.sslip.io/preview/037a5ad03c024b0bea). The chat on [the project's own website](https://hamza-akhtar540.github.io/site-answers/) runs on it too.

This is an independent project. It is not affiliated with TensorPass.

## Run it

You need Node.js 24 or later, and Google Chrome to read sites whose pages are written by JavaScript.

```bash
npm install
npm start        # then open http://localhost:4700
```

Type an address, wait for the pages to be read, and press **Open the chat**. An answer needs an AI account, through AI Wallet or a sign in to OpenRouter.

## How it works

1. `src/crawl.ts` reads the site's public pages from its sitemap, or by following its links. It obeys robots.txt and noindex, and stays under the address's path, such as `/docs`.
2. When a page arrives empty, as with sites built in Lovable and similar tools, `src/render.ts` opens it in Chrome and reads what its script writes.
3. `src/extract.ts` and `src/passages.ts` keep the text a visitor sees, cut into passages under their headings.
4. `src/store.ts` indexes the passages with SQLite's full text search, one index per site. No model and no embeddings are used.
5. `src/tools.ts` serves two read-only MCP tools, `search_site` and `read_page`. The visitor's own AI calls them and writes the answer.

### Ownership, with no accounts

Each person who types an address gets a site id of their own inside the two lines. The chat works on a site only once those lines are found on the page at that address, as an element and not as text. The first visit after the owner pastes them starts the check, so there is nothing else to press.

Someone else who types the same address gets another id, which the site never contains, so there is no claim to steal or to block. The browser that added a site holds a random key in an `HttpOnly` cookie, and the database holds only its hash.

### Counting

A search or a page read is counted before the work, in one SQL statement that also checks the month's limit, so calls that arrive together cannot pass it, even from several processes. A call that fails through a fault here is given back. Past the limit, the visitor's AI gets a reason it can pass on, and the chat does not break. `src/plans.ts` holds every limit.

## What could go wrong, and what stops it

| Risk | What stops it |
|---|---|
| An address that leads to a private network | `src/net.ts` checks each address inside the socket's own DNS lookup, on every redirect. Chrome's traffic goes through `src/guardedProxy.ts`, which does the same |
| A hostile page opened in Chrome | Chrome's own sandbox, a throwaway profile, and a 40 second limit that also stops a script that never ends |
| Using this service to flood someone's site | 3 pages at a time, 25 pages for a trial, 10 readings of one host an hour, 10 readings an hour for each visitor |
| Using up another owner's month | 200 calls a day for each visitor on each site, with an IPv6 network counted as one visitor. Someone with many addresses can still do it |
| Another website using a site's tools | Browsers are held to the site's own origin. A program can send any origin, so the limits above are what hold it. The pages are public either way |
| A site that changes hands | The lines are looked for every day. Seven days after they are gone, the site and its data are deleted |

## Put it online

`compose.yaml` runs the service as a user without rights, with Chrome's sandbox on. The service's own port is open to that computer only, so there are two ways to let visitors in.

**On a server with a public address.** On an empty Ubuntu server with ports 80 and 443 open in the cloud's firewall:

```bash
git clone https://github.com/hamza-akhtar540/site-answers && cd site-answers
sudo ./deploy/setup.sh
```

This installs Docker, starts the service behind Caddy, and gets an HTTPS certificate for `<the address>.sslip.io`, a free name that points at the server. Pass a domain of your own to use that instead. Run it again after `git pull` to update. It has been run on Ubuntu 24.04 on an Oracle Cloud server (x86, 1 core, 4 GB of memory), where the service came back by itself after a reboot.

**From any other computer.** A [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) brings visitors in with no open port, and needs a domain on Cloudflare:

```bash
cat > .env <<'EOF'
PUBLIC_URL=https://answers.example.com
CLIENT_IP_HEADER=cf-connecting-ip
TUNNEL_TOKEN=...
EOF
docker compose --profile public up -d --build
```

Set `CLIENT_IP_HEADER` only when the service can be reached through that proxy alone, because the header is trusted.

- `GET /healthz` gives the uptime, the queue, the number of faults and how long recent tool requests took.
- The log has one JSON line for each request, with no visitor address, question or site id.
- A copy of the database is made each day in `copies`, and the last three are kept.
- `npm run admin -- list | demo <address> | delete <id>` manages the sites. In the container, use `docker compose exec site-answers node src/admin.ts list`.

One process and one SQLite file serve everything. The limits for a minute and a day are kept in memory, so they start again with the service. The month's count is in the database and does not.

## Check it

```bash
npm test             # unit and service tests, with a small site they serve themselves
npm run typecheck
npm run e2e          # an owner's whole path in Chrome, with a scripted stand-in for the AI
npm run eval         # reads https://tensorpass.app/docs once, then scores 24 questions
npm run load         # searches from many visitors at once, on that same site
```

On TensorPass's docs, 65 pages, the right page came first for 21 of the 24 questions, and in the first three for 23. The questions were written before any search was run. One ranking weight was then chosen on them, and every value from 0.1 to 0.8 gave the same score.

On that site, on one laptop (Apple M1 Pro) with the visitors on the same machine, 32 visitors at once got 457 searches a second with no failures. Half took under 61 ms and 95% under 119 ms. For one visitor at a time, half took under 2.5 ms.

These checks cover the search and the chat, not how well a real model answers.

## Not done yet

- The public copy is a demo on one small trial server. It may move or stop, so do not rely on it for a real site yet.
- PDFs are not read. Neither is text that appears only after a click, unless the page already holds it.
- Search matches words and their endings. It does not know synonyms or spelling variants, such as colour and color.
- An owner who clears their cookies cannot manage the site from the browser. They can add it again and paste the new lines, and the old site is deleted a week later.
