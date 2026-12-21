# Decisions

Why JustSend works the way it does. Each entry is a decision the code alone doesn't explain: a trade-off that was weighed, a simpler option that won, or a rule that shouldn't be quietly undone. Everything here describes the app as it is. The [architecture](architecture.md) says how it's built, and the [protocol](protocol.md) defines every byte.

## Hosting: free, and unable to cost money

JustSend must never be able to send anyone a bill, however many people use it and however much they send. The design gets there by keeping the expensive part, the files, off the server entirely: the bytes go directly from one browser to the other over WebRTC, end-to-end encrypted, and never touch Cloudflare. What's left for Cloudflare is small and fixed in size: the pages, and a few signaling messages per transfer.

The pages are static assets, which Cloudflare serves for free and without limits on every plan. Only `/api/*` runs code: a Worker, a Durable Object "Room" per link that passes the browsers' messages over WebSockets, and a single "Stats" Durable Object for anonymous counters. These run on the Workers Free plan, where going over a limit means requests are refused, not billed. The limits are generous for this: about 100,000 Worker requests and 100,000 Durable Object requests a day, with incoming WebSocket messages counted at 20 to 1, and Rooms hibernate between messages, so an open link that's waiting costs nothing.

Host JustSend on the Free plan, ideally in a Cloudflare account of its own with no payment method on file, so nothing can be charged even by mistake, such as a paid product switched on by accident ([hosting.md](hosting.md) has the steps, and what never to switch on). The public instance at justsend.hlozancic.top runs on the Free plan in an account it shares with a few other sites. That still can't bill anyone, but it shares their daily quota: a flood of requests to JustSend could leave those sites' Workers refused until 00:00 UTC too, and theirs JustSend.

**Every deploy names that account.** `wrangler.jsonc` carries its `account_id`, so `wrangler deploy` can't land in whichever account the machine happens to be logged in to, such as a work account on Workers Paid; that was the one path to a bill. `npm run deploy` refuses without a real ID there, shows `wrangler whoami`, and asks before it builds and uploads.

The worst that abuse can do is use up the day's free quota, which makes JustSend unavailable until it resets at 00:00 UTC. It can cost availability, never money. Per-address limits slow one address down, but can't stop a determined one with many addresses ([signaling.md](signaling.md#limits)). What they spare is only the Durable Objects' share: every request to `/api/*`, a refused one included, still counts toward the Worker's own 100,000 daily requests, which no limit inside the Worker can protect.

## No TURN relay in v0.1

**Context.** When both networks block a direct connection, WebRTC needs a TURN relay to carry the bytes. Cloudflare's TURN service needs a card, costs $0.05 per GB after the first 1,000 GB each month, and has no hard spending cap, which is exactly the kind of bill this design rules out.

**Decision.** No relay. The Worker hands out Cloudflare's free public STUN server and nothing else (`ICE_SERVERS` in `wrangler.jsonc`), so no TURN credentials are ever minted.

**Consequences.** By a common rule of thumb, roughly 10–20% of network pairs can't connect directly. That figure isn't measured for JustSend. For those pairs the transfer can't start, and both pages say so plainly, 25 seconds after the handshake at most, instead of failing quietly. The send page reports whether its direct connection worked to an anonymous daily counter (`/api/stats`), so the real share will be measured rather than guessed. If it turns out to matter, a relay through the Durable Object can be added later, and it too would fail closed at $0, running out of free quota instead of running up a bill.

## Plain TypeScript, no framework

**Context.** JustSend has two small app pages and two plain ones. It handles keys and strangers' file names, so its interface should be easy to read in full, and it runs under a CSP that allows no HTML from strings.

**Decision.** Plain TypeScript and hand-written CSS, built by Vite, with no UI framework. The app computes plain view objects (`src/ui/view.ts`) and the interface draws them with a few DOM helpers. Text goes in with `textContent` only, and `src/no-html-sinks.test.ts` fails on any HTML sink.

**Consequences.** The pages ship two runtime libraries, `@hpke/core` and `@hpke/hybridkem-x-wing`, plus the Geist fonts. Everything else a reviewer reads is this repository. There is no reactivity: `update(view)` is cheap and idempotent, and the app calls it whenever anything changes. DOM code is written by hand.

## HPKE in export-only mode with X-Wing, and each file as an AES-256-GCM STREAM

**Context.** The keys must stay safe against a future quantum computer. The sender must know it reached the host who made the link, and the host must know the sender holds the link. Files can be any size, must be checked before anything reaches storage, and must be able to resume after a dropped connection. WebCrypto has no streaming hash.

**Decision.** The handshake is HPKE (RFC 9180) in base mode with the X-Wing KEM (ML-KEM-768 + X25519), HKDF-SHA256, and the export-only AEAD. HPKE only agrees on a secret. JustSend's own key schedule then mixes that secret with the link's secret and a hash of the whole handshake, and derives every key from the result: confirmations, signaling, control messages and files, one per direction ([protocol.md §4–5](protocol.md#4-the-handshake)). Each file is a STREAM, as in age: chunks of 65,472 bytes under the file's own AES-256-GCM key, with the chunk counter and a last-chunk flag as the nonce and the frame header as associated data ([§8](protocol.md#8-the-file-stream)).

**Consequences.**

- X-Wing stays secure as long as either ML-KEM-768 or X25519 does.
- Only someone with the link can compute any key, because the link secret is the salt of the session secret. The pin in the link authenticates the host's key, so the server can't substitute its own.
- Every chunk is authenticated in order, with the file's end, so a truncated, reordered or modified file fails closed and no unverified byte is written. There is no whole-file hash, and none is needed.
- Keys are per handshake, per batch and per file, so a resumed file continues under new keys and no key ever sees a nonce twice.
- A second implementation needs X-Wing and HPKE's exporter. The known-answer vectors in `src/core/vectors/` pin every step.
- The JavaScript ML-KEM implementation isn't hardened against timing attacks by a local observer ([§16](protocol.md#16-threat-model)).

## Acknowledged only once it's on disk, and delivered only on a receipt

**Context.** "Delivered" has to mean that the file is in the recipient's storage, not that it left the sender's browser. Bytes can sit in data channel buffers, and resuming needs to know exactly what was written.

**Decision.** The host counts a chunk as written only when its write has resolved, and acknowledges in coalesced acks, at least every 1 MiB. It sends `file-done` only after the file is closed, and `batch-done` after the last one. The sender never has more than 16 MiB unacknowledged, and shows a file as delivered only on its receipt ([§10](protocol.md#10-batches-flow-control-and-receipts)).

**Consequences.**

- Memory stays bounded on both sides whatever the file size, and slow storage slows the sender down instead of filling a buffer.
- After a drop, the host's `resume-from` is authoritative, because it knows what it durably wrote.
- Receipts travel on the encrypted, authenticated channel, so neither the server nor the network can forge one.
- In folder mode, Chrome moves a file into place only after its Safe Browsing check, which takes a moment for large files, so "Delivered" can come a little after the last byte.
- One window per round trip caps the speed: 16 MiB at 100 ms is 160 MiB/s, well above what real connections carry.

## Reconnect tokens for both the host and the sender

**Context.** Networks change and laptops sleep. A socket that dropped can linger half-open on the server for a while, so the Room has to tell the same person coming back apart from someone else.

**Decision.** Each page makes a random 32-byte token once, for the page's life, not once per connection. It sends the token in `claim` or `join`, and the Room keeps only its SHA-256. The same token takes the seat back and the older socket is closed. A different token gets `room-taken` (host) or `busy` (sender) ([signaling.md](signaling.md#host)).

**Consequences.**

- A blip or a network change reconnects to the same room without anyone noticing. A host has 5 minutes to come back.
- Nobody else can claim a live link's room.
- Every connection gets a new peer id, so signals meant for an old connection are never mistaken for the new one's.
- The token lives only in the page. A reload loses it, together with the host's keys, so reloading the host's page ends the link.

## The host starts every handshake

**Context.** Handshakes restart after every lost connection. If both sides could start one, they could start at the same moment and cross. The host's `hello` carries its public key and a fresh nonce, and that nonce is what makes a replayed `init` fail ([§4.4](protocol.md#44-why-this-is-enough)).

**Decision.** Only the host sends `hello`: when a sender joins, when the Room's `claimed` names a sender other than the one it has a working connection with, and when its connection to a sender still in the room dies. The sender is passive. A newer `hello` always wins, and the host answers only `init`s for its latest nonce. A sender whose connection died waits 2 seconds for the host's `hello`, then rejoins the room, which makes the host start over.

**Consequences.** Two handshakes never race, and the sender's side stays simple. Each handshake makes a new `RTCPeerConnection` with fresh keys, which are never reused.

## The Cloudflare Vite plugin stays on 1.x

**Context.** `@cloudflare/vite-plugin` 2.x no longer reads Wrangler configuration files: it wants a `cloudflare.config.ts`, made by `cf migrate`. It also no longer writes `.wrangler/deploy/config.json`, which sends `wrangler deploy` to the build.

**Decision.** `package.json` keeps the plugin at `^1.72.3`. `wrangler.jsonc` stays the one configuration, and `vite.config.ts` moves the generated deploy configuration beside it.

**Consequences.** `wrangler deploy`, `wrangler deploy --dry-run` in `npm run validate`, and `npm run preview` keep working. npm's `latest` tag is 2.x, so updates use `npm install @cloudflare/vite-plugin@latest-1`. Moving to 2.x is a migration of its own, not a version bump.

## `@cloudflare/vitest-plugin` for the Worker tests

**Context.** The Worker and its Durable Objects should be tested in the real Workers runtime, with `wrangler.jsonc`'s bindings. That used to be `@cloudflare/vitest-pool-workers`, which npm now marks as renamed to `@cloudflare/vitest-plugin` and no longer updated.

**Decision.** `vitest.config.ts` runs the Worker tests through `cloudflareTest()` from `@cloudflare/vitest-plugin`, with `ICE_SERVERS` set to `[]` as in local development.

**Consequences.** One `npm test` runs the Node tests, the browser tests in three engines, and the Worker tests in `workerd`.

## Trusted Types, with one policy, only for Worker URLs

**Context.** The pages show strings from strangers, such as file names, and a script injected into the page would see keys and files.

**Decision.** The CSP requires Trusted Types for scripts and allows one policy, `justsend` (`public/_headers`). The pages never make HTML from strings. The policy has only `createScriptURL`, which accepts nothing but this site's own scripts, and only `startWorker` in `src/workers/index.ts` uses it, to start module Workers.

**Consequences.**

- In browsers that enforce Trusted Types, `innerHTML` and the other HTML sinks throw, and so does `new Worker(...)` with a plain address.
- Every new Worker goes through `startWorker`.
- Where a browser doesn't enforce Trusted Types, `src/no-html-sinks.test.ts` and review are the guard.
- The build keeps the CSP at `'self'`: no inline module preload polyfill and no `data:` assets (`vite.config.ts`).

## Dark theme only

**Context.** JustSend is meant to look modern, simple and a little sci-fi, and nothing like Commit's playful apps for kindergartens. The look is a dark console: near-black surfaces, hairlines, one ion-cyan accent for what is live or actionable, and a beam whose states differ by light, line and shape (`src/styles/tokens.css`, `src/styles/beam.css`).

**Decision.** One dark palette, declared with `color-scheme: dark` in the CSS and in every page's `<meta name="color-scheme">`. There is no light variant.

**Consequences.** There is one set of colours to check, and every text colour meets WCAG AA on every surface. The browser's own controls and scrollbars match. People who prefer a light theme get the dark one. A light theme later would need a second set of tokens, checked the same way.

## Keeping the screen on while a link waits: a switch, off by default

**Context.** Someone makes a link, sends it, and leaves the computer while they wait for the files. If the computer goes to sleep, a sender who opens the link meanwhile is told the recipient's page isn't answering, and once the host has been gone 5 minutes the room ends. The pages already keep the screen on while files move. A web page can only keep the _screen_ on: the Wake Lock API's `screen` type is the only one, and there is no way to keep the system awake with the screen off. People who'd want it rarely know that macOS and Windows have a setting for it, or a terminal command.

**Decision.** The receive page has a switch, **Keep the screen on**, under the link. Turned on, it holds a screen Wake Lock for as long as a link is open, waiting or not, and stays on for the page's next links. It is off on every page load. Under it the page says what it does, that the screen won't lock, and that it works only while the page is in front. When the browser refuses (battery saver, a permission), it says so in place of that. Browsers without a Wake Lock don't show it ([architecture.md](architecture.md#where-state-lives)).

**Consequences.**

- A computer left with the switch on stays awake while the page is in front, and the link keeps working.
- Its screen doesn't lock either, which is why the switch is off by default and says so.
- Browsers let go of the Wake Lock when the page is hidden: another tab in front, the window minimised, or the lid closed. It is taken again when the page is back in front.
