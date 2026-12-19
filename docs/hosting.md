# Hosting

JustSend runs on Cloudflare's Workers Free plan as one Worker with static assets and two SQLite-backed Durable Objects. The pages are static files. The Worker answers only `/api/*`: one `Room` Durable Object per link relays the signaling, and one `Stats` Durable Object keeps the anonymous daily counters. The files themselves go straight from one browser to the other and never reach Cloudflare. Why this can't cost money is in [decisions.md](decisions.md#hosting-free-and-unable-to-cost-money).

## A dedicated free account, with no card

Host JustSend in a Cloudflare account of its own, on the Free plan, with no payment method on file.

- **Free plan limits are per account.** Every Worker and Durable Object in an account shares the same daily quota. A busy day for JustSend must not take down other apps that live in the same account, and theirs must not take down JustSend.
- **With no card on file, nothing can ever be charged.** On the Free plan, going over a limit refuses requests instead of billing them. Without a payment method, a paid product can't be switched on by mistake either.

## Deploy

You need Node.js 24, npm, and the repository set up as in the [README](../README.md#run-it-locally).

1. Run `npx wrangler login` and sign in to the dedicated account.
2. Run `npm run validate`. It runs every check CI runs, builds, and ends with `wrangler deploy --dry-run`, which uploads nothing.
3. Run `npm run build`. It writes the pages to `dist/client` and the Worker to `dist/justsend`, and leaves `.wrangler/deploy/config.json`, which points Wrangler at the build instead of the sources.
4. Run `npx wrangler deploy`. It uploads the build with the configuration generated from `wrangler.jsonc`. The first deploy also creates the `Room` and `Stats` Durable Object classes, from the `v1` migration.
5. Open the Worker's `workers.dev` address, `https://justsend.<your-subdomain>.workers.dev`, which Wrangler prints after deploying. The subdomain is the account's own, chosen once for the whole account.

To update, run `npm run build` and `npx wrangler deploy` again. Always build first: `wrangler deploy` uploads whatever the last build left in `dist/`. Open pages keep the code they loaded. Cloudflare restarts Durable Objects on a deploy, which closes their WebSockets; the pages reconnect with the same token, and a transfer on a direct connection carries on.

### A custom domain

Optional. Add the domain to the account as a zone on the Free plan, then add it to the Worker in the dashboard (**Workers & Pages → justsend → Settings → Domains & Routes**). Nothing in the code needs to change: the Worker only accepts WebSocket upgrades whose `Origin` is the request's own origin, so any domain works ([signaling.md](signaling.md#connecting)). Links use the address the host's page was opened on.

Keep the domain's registration outside this account. Buying it through Cloudflare's registrar needs a payment method, and this account must not have one.

The `workers.dev` address stays on as well (`"workers_dev": true` in `wrangler.jsonc`). Version preview addresses are off (`"preview_urls": false`).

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
- The answer is cached for 5 minutes (`Cache-Control: public, max-age=300`). Each uncached call is one Worker request and one Durable Object request.

Nothing else is kept: a row is a date and two numbers ([signaling.md](signaling.md#stats)).

## What "busy today" means

The Free plan's limits are daily. When one is used up, Cloudflare refuses the requests that need it until it resets at 00:00 UTC. Nothing is billed. The limits that matter here are about 100,000 Worker requests and 100,000 Durable Object requests a day (incoming WebSocket messages count 20 to 1), and Durable Object storage writes and duration ([signaling.md](signaling.md#running-out-of-quota)).

The pages are static assets, so they keep loading. A new link can't be made and an open one can't be joined: both pages ask `/api/health`, which answers `503` or `429`, and say "JustSend is busy today" with the time of the reset in the person's own time zone. Transfers already on a direct connection don't need the Worker and carry on.

The worst that abuse can do is use up the day's quota. A Worker rate limit allows at most 20 new rooms a minute from one address ([signaling.md](signaling.md#limits)), which slows a script down but can't stop a determined one.

## Tooling notes

- **Wrangler prints a notice about the `cf` CLI** at the start of every command. JustSend keeps using Wrangler; nothing needs to change. Set `WRANGLER_HIDE_BANNER=true` to hide the banner. Don't run `cf migrate`: it rewrites the project's configuration for the 2.x Vite plugin (below).
- **`@cloudflare/vite-plugin` stays on 1.x** (`^1.72.3` in `package.json`). Version 2.x no longer reads Wrangler configuration files, so it would ignore `wrangler.jsonc`, and it no longer writes the `.wrangler/deploy/config.json` that sends `wrangler deploy` to the build (`vite.config.ts` moves that file beside `wrangler.jsonc`). npm's `latest` tag is 2.x, so update with `npm install @cloudflare/vite-plugin@latest-1`, not `@latest` ([decisions.md](decisions.md#the-cloudflare-vite-plugin-stays-on-1x)).
- **`compatibility_date`** in `wrangler.jsonc` is the newest date both installed `workerd` builds (Wrangler's and the Vite plugin's) accept. Raise it deliberately, after reading what the newer dates change.
- **`worker-configuration.d.ts`** is generated by `npm run types` from `wrangler.jsonc`. `npm run check` fails when it is out of date.
- **`ICE_SERVERS`** is Cloudflare's public STUN server in `wrangler.jsonc`, so the deployed site always has it. Local development and the tests use `[]`: `vite.config.ts` overrides it for `npm run dev`, `npm run preview` passes `--var ICE_SERVERS:[]`, and `vitest.config.ts` sets it for the Worker tests.
