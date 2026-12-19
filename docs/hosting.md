# Hosting

_Unfinished._ JustSend deploys as one Cloudflare Worker with static assets and two SQLite-backed Durable Objects, all within the Workers Free plan: `npm run build` writes the pages to `dist/client` and the Worker to `dist/justsend`, and `wrangler deploy` uploads both, using the configuration the build generated from `wrangler.jsonc`. Use a dedicated Cloudflare account on the Free plan with no payment method, so nothing can ever be charged ([decisions.md](decisions.md#hosting-free-and-unable-to-cost-money)). The full walkthrough will follow once the app works end to end.
