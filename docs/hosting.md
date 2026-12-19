# Hosting

JustSend runs on Cloudflare's Workers Free plan as one Worker with static assets and two SQLite-backed Durable Objects. The pages are static files. The Worker answers only `/api/*`: one `Room` Durable Object per link relays the signaling, and one `Stats` Durable Object keeps the anonymous daily counters. The files themselves go straight from one browser to the other and never reach Cloudflare. Why this can't cost money is in [decisions.md](decisions.md#hosting-free-and-unable-to-cost-money).

## A dedicated free account, with no card

Host JustSend in a Cloudflare account of its own, on the Free plan, with no payment method on file.

- **Free plan limits are per account.** Every Worker and Durable Object in an account shares the same daily quota. A busy day for JustSend must not take down other apps that live in the same account, and theirs must not take down JustSend.
- **With no card on file, nothing can ever be charged.** On the Free plan, going over a limit refuses requests instead of billing them. Without a payment method, a paid product can't be switched on by mistake either.
- **Turn on two-factor authentication** for the account (**My Profile → Authentication**), and for every member's login. The account serves the JavaScript that every visitor runs, and that code is the trust root: whoever can deploy to the account can serve pages that leak keys and files ([protocol.md §16](protocol.md#16-threat-model)).

### The account ID pins every deploy

`wrangler.jsonc` names the account in `account_id`. Without one, `wrangler deploy` would use whichever account the machine happens to be logged in to: a work account on Workers Paid, say, where usage is billed with no cap. That is the one way a deploy could cost money, so `npm run deploy` refuses without a real ID there. The repository names the account the public instance runs in.

1. Find the dedicated account's ID: in the [dashboard](https://dash.cloudflare.com), search (<kbd>Cmd</kbd>/<kbd>Ctrl</kbd>+<kbd>K</kbd>) for **Copy account ID**, or copy it from **Account details** on the **Workers & Pages** page. It is 32 hexadecimal characters. `npx wrangler whoami` also lists the IDs of the accounts you're logged in to.
2. Put it in `wrangler.jsonc`, replacing the one there: `"account_id": "<the 32 characters>"`, and commit it. An account ID isn't a secret: it identifies the account, and only a login can act on it.

**A fork deploys to its own account,** so it replaces the ID with its own before its first deploy, and removes or replaces the `routes` entry, which names the public instance's domain. Never deploy someone else's ID: Wrangler would refuse anyway, since your login has no access to their account.

## Deploy

You need Node.js 24, npm, and the repository set up as in [development.md](development.md#run-it-locally).

1. Run `npx wrangler login` and sign in with a login that can use the dedicated account.
2. Run `npm run validate`. It runs every check CI runs, builds, and ends with `wrangler deploy --dry-run`, which uploads nothing.
3. Run `npm run deploy`. It refuses unless `wrangler.jsonc` names a real account ID (and `CLOUDFLARE_ACCOUNT_ID`, if set, agrees), then prints `wrangler whoami`: the email Wrangler is logged in as, and the accounts and IDs it can use.
4. **Read it, and answer the question.** Check that the account ID in `wrangler.jsonc` is the dedicated account's, that this login can use it, and that nothing else looks wrong. Only a `y` goes on: the script then builds the pages to `dist/client` and the Worker to `dist/justsend`, and runs `wrangler deploy`, which uploads that build to the account in `wrangler.jsonc`. The first deploy also creates the `Room` and `Stats` Durable Object classes, from the `v1` migration. (`npm run deploy -- --yes` skips the question, for someone who has just read `whoami`; without a terminal and without `--yes`, it refuses.)
5. Open the Worker's `workers.dev` address, `https://justsend.<your-subdomain>.workers.dev`, which Wrangler prints after deploying. The subdomain is the account's own, chosen once for the whole account.

To update, run `npm run deploy` again. **Always use `npm run deploy`, never a bare `wrangler deploy`:** the script checks the account and builds first, while `wrangler deploy` uploads whatever the last build left in `dist/`. Open pages keep the code they loaded. According to Cloudflare's documentation, a Durable Object that is hibernating takes the new code with its WebSockets still connected, and a Room hibernates for most of a transfer: the files don't pass through it, and the runtime answers the pages' keepalive pings without waking it. A Room still active when the update's deferral window runs out (300 seconds by default) is reset, which disconnects its WebSockets. The pages then reconnect with the same token. If the Room saw the sockets close, it still knows the sender coming back is the same page, and a transfer carries on over its direct connection; if not, the host starts over with a new handshake and the transfer resumes where it stopped. None of this has been tried on a real deploy yet.

### A custom domain

Optional. Add the domain to the account as a zone on the Free plan, then name it in `wrangler.jsonc`'s `routes`, as `{ "pattern": "send.example.com", "custom_domain": true }`; the next deploy creates its DNS record and certificate. Nothing else needs to change: the Worker only accepts WebSocket upgrades whose `Origin` is the request's own origin, so any domain works ([signaling.md](signaling.md#connecting)). Links use the address the host's page was opened on.

Keep the domain's registration outside this account. Buying it through Cloudflare's registrar needs a payment method, and this account must not have one.

The public instance turns the `workers.dev` address off (`"workers_dev": false` in `wrangler.jsonc`), so it has one address, and every request goes through the domain's zone, where a rate limiting rule can stand in front of the Worker ([below](#a-rate-limiting-rule-in-front-of-the-worker)). Without a custom domain, set it to `true`: `workers.dev` is then the only address. Version preview addresses are off (`"preview_urls": false`).

The pages are sent with `Strict-Transport-Security: max-age=31536000` (`public/_headers`), so browsers that have visited once only use HTTPS for a year. It leaves out `includeSubDomains` and `preload` on purpose: on a custom domain, the domain's other subdomains aren't this site's to force onto HTTPS. `workers.dev` is on the browsers' HSTS preload list as a whole anyway.

## Never enable

- **TURN, or Cloudflare Realtime.** It needs a card, costs $0.05 per GB after the first 1,000 GB each month, and has no hard spending cap. JustSend v0.1 has no relay on purpose ([decisions.md](decisions.md#no-turn-relay-in-v01)).
- **Workers Paid, or a payment method.** Either turns "refused until midnight UTC" into "billed".
- **Logs, traces and observability.** They are off in `wrangler.jsonc` on purpose (`observability`, `logs` and `traces` all disabled): the Room handles who connects to which room, and none of that should be written down. The privacy page says they're off. Don't turn on Workers Logs, Logpush, Web Analytics or anything else in the dashboard that records visitors without changing the privacy page first.

Wrangler itself sends no usage metrics about the project (`"send_metrics": false`).

## Reading `/api/stats`

```sh
curl https://justsend.<your-subdomain>.workers.dev/api/stats
```

```json
{ "days": [{ "date": "2026-12-19", "iceFailed": 3, "iceOk": 41 }] }
```

- `days` covers the last 30 UTC dates, today included, oldest first. Days without reports are left out, and older rows are deleted.
- `iceOk` counts send pages whose direct connection opened; `iceFailed` counts those whose first connection never did, which with no relay means the two networks couldn't reach each other. Only the sender's page reports, at most once for each outcome, so a page that failed and then connected on Try again counts once in each.
- `iceFailed / (iceFailed + iceOk)` is roughly the share of transfers that a relay would rescue. That number decides whether JustSend needs one.
- **The counts are indicative, not exact.** Anyone can make a link and point their own sender pages at it, and each connection may report once, so a script could inflate either number. The limit of 30 sender connections a minute from one address blunts that, but can't rule it out. Read them as a trend over days, next to what people tell you.
- The answer is cached for 5 minutes in browsers (`Cache-Control: public, max-age=300`). Each uncached call is one Worker request and one Durable Object request, and one address may make 10 a minute ([signaling.md](signaling.md#limits)).

Nothing else is kept: a row is a date and two numbers ([signaling.md](signaling.md#stats)).

## What "busy today" means

The Free plan's limits are daily. When one is used up, Cloudflare refuses the requests that need it until it resets at 00:00 UTC. Nothing is billed. The limits that matter here are about 100,000 Worker requests and 100,000 Durable Object requests a day (incoming WebSocket messages count 20 to 1), and Durable Object storage writes and duration ([signaling.md](signaling.md#running-out-of-quota)).

The pages are static assets, so they keep loading. A new link can't be made and an open one can't be joined: both pages ask `/api/health`, which answers `503` or `429`, and say "JustSend is busy today" with the time of the reset in the person's own time zone. Transfers already on a direct connection don't need the Worker and carry on.

The worst that abuse can do is use up the day's quota, and that costs nothing. Per-address limits slow it down ([signaling.md](signaling.md#limits)): from one IPv4 address or IPv6 /64, at most 20 new rooms, 30 sender connections, 60 health checks that reach a Durable Object, and 10 stats reads a minute. They slow one address down, and a refused request never reaches a Durable Object, which is what the signaling uses, but they can't stop a determined script with many addresses. They can't protect the Worker's own 100,000 daily requests: every request to `/api/*` runs the Worker and counts, a refused one included, so about 100,000 requests from anywhere still end the day. Nothing inside the Worker can prevent that, and Cloudflare's own DDoS protection only stops floods it recognizes as attacks.

### A rate limiting rule in front of the Worker

With a custom domain, the zone's Free plan includes one WAF rate limiting rule, which Cloudflare applies before the Worker runs, so a request it blocks never counts toward the Worker's daily requests. Set `"workers_dev": false` with it, so no address goes around it. The public instance has no such rule for now: its zone's one rule is taken by another site. In the dashboard, open the domain's zone, then **Security → Security rules → Create rule → Rate limiting rule**:

- **If incoming requests match:** URI Path starts with `/api/rooms/`, or URI Path equals `/api/health`, or URI Path equals `/api/stats`. The Free plan matches on the path only, not the host, so these name JustSend's own addresses rather than all of `/api/`, which other sites on the same zone may use.
- **With the same characteristics:** IP, the only one the Free plan has.
- **When rate exceeds:** 30 requests per 10 seconds.
- **Then take action:** Block, for 10 seconds.

Why 30: the Worker's own per-address limits add up to 120 requests a minute, 20 every 10 seconds ([signaling.md](signaling.md#limits)), so a real page never reaches this rule. It needs that room, because a page that finds `/api/health` answering `429` says "JustSend is busy today". The rule holds one address to 3 requests a second. That still adds up to the whole day's quota in about nine hours, so it raises the bar from one script to several, but it isn't a cap.

## Tooling notes

- **Wrangler prints a notice about the `cf` CLI** at the start of every command. JustSend keeps using Wrangler; nothing needs to change. Set `WRANGLER_HIDE_BANNER=true` to hide the banner. Don't run `cf migrate`: it rewrites the project's configuration for the 2.x Vite plugin (below).
- **`@cloudflare/vite-plugin` stays on 1.x** (`^1.72.3` in `package.json`). Version 2.x no longer reads Wrangler configuration files, so it would ignore `wrangler.jsonc`, and it no longer writes the `.wrangler/deploy/config.json` that sends `wrangler deploy` to the build (`vite.config.ts` moves that file beside `wrangler.jsonc`). npm's `latest` tag is 2.x, so update with `npm install @cloudflare/vite-plugin@latest-1`, not `@latest` ([decisions.md](decisions.md#the-cloudflare-vite-plugin-stays-on-1x)).
- **`compatibility_date`** in `wrangler.jsonc` is the newest date both installed `workerd` builds (Wrangler's and the Vite plugin's) accept. Raise it deliberately, after reading what the newer dates change.
- **`worker-configuration.d.ts`** is generated by `npm run types` from `wrangler.jsonc`. `npm run check` fails when it is out of date.
- **`ICE_SERVERS`** is Cloudflare's public STUN server in `wrangler.jsonc`, so the deployed site always has it. Local development and the tests use `[]`: `vite.config.ts` overrides it for `npm run dev`, `npm run preview` passes `--var ICE_SERVERS:[]`, and `vitest.config.ts` sets it for the Worker tests.
