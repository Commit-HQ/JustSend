# Changelog

What's new in each version of JustSend, newest first. The version and commit a page was built from are in the footer of every page.

## Unreleased

- **Keep the screen on while you wait.** A switch under your link keeps the screen on for as long as the link is open, so your computer doesn't go to sleep before the files arrive. It's off by default, since the screen doesn't lock while it's on, and it works while the page is in front.

## 0.1.0 (2026-12-19)

The first JustSend: ask anyone for files, and they arrive straight on your computer, peer to peer and end-to-end encrypted with post-quantum keys.

- **Receiver first.** Press Create link and send the link. The person with the files opens it, picks files and presses Send. Nothing connects before that, so chat apps' link previews can't use the link up.
- **Straight from browser to browser.** Files travel over a direct WebRTC connection. The server only introduces the two browsers, and never sees the files, their names or their sizes.
- **Post-quantum, end to end.** Keys come from HPKE with X-Wing (ML-KEM-768 + X25519), mixed with the secret in the link, and each file is encrypted with AES-256-GCM, chunk by chunk. A tampered, reordered or cut-short transfer stops before anything is written, and the link's key fingerprint keeps the server from getting in the middle.
- **Into a folder, or into the browser.** Chrome and Edge write each link's files into a new folder inside one you pick. Firefox and Safari keep them in the browser until you press Save, Save all or Clear.
- **Delivered means delivered.** The send page says Delivered only once the receiving browser confirms each file is written and closed.
- **Survives dropped connections.** If the connection drops, both pages reconnect and carry on from the exact chunk that was written, for up to three minutes.
- **Honest when it can't connect.** There is no relay yet. When two networks can't reach each other directly, both pages say so and suggest another network, such as a phone hotspot. Anonymous daily counters at `/api/stats` measure how often that happens.
- **Batches.** Up to 1,000 files at a time, and more batches over the same link while it's open. One sender at a time; a link lasts 24 hours, and you can close it whenever you like.
- **Every problem in plain words,** with what to do next: an ended or expired link, no space left, a lost folder permission, being offline, and "JustSend is busy today" with the local time it resets.
- **Hard to lose by accident.** The pages ask before you leave mid-transfer or with unsaved files, keep the tab from being frozen in the background, and keep a phone's screen on while files move.
- **Pages:** the start page, the send page, How it works, Privacy and a kind 404, in a dark, sci-fi look with a beam that shows the connection's state.
- **A server that can't cost money.** One small Cloudflare Worker with Durable Objects on the Workers Free plan, keeping no logs and nothing about a link after it ends. `npm run deploy` refuses to deploy anywhere but the dedicated free account named in `wrangler.jsonc`.
- **Strict by default.** HTTPS only, a Content Security Policy that allows only the site's own files, and Trusted Types.
- **Documented and tested.** The wire protocol with known-answer vectors and a threat model, the signaling contract, the architecture and decisions, and how to host a copy on a free account. Unit tests run in Node, three browser engines and the Workers runtime; end-to-end tests run real transfers between two browsers.
