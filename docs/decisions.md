# Decisions

Why JustSend works the way it does. Each entry is a decision the code alone doesn't explain: a trade-off that was weighed, a simpler option that won, or a rule that shouldn't be quietly undone. The [architecture](architecture.md) says how it's built.

## Hosting: free, and unable to cost money

JustSend must never be able to send anyone a bill, however many people use it and however much they send. The design gets there by keeping the expensive part, the files, off the server entirely: the bytes go directly from one browser to the other over WebRTC, end-to-end encrypted, and never touch Cloudflare. What's left for Cloudflare is small and fixed in size: the pages, and a few signaling messages per transfer.

The pages are static assets, which Cloudflare serves for free and without limits on every plan. Only `/api/*` runs code: a Worker, a Durable Object "Room" per link that passes the browsers' messages over WebSockets, and a single "Stats" Durable Object for anonymous counters. These run on the Workers Free plan, where going over a limit means requests are refused, not billed. The limits are generous for this: about 100,000 Worker requests and 100,000 Durable Object requests a day, with incoming WebSocket messages counted at 20 to 1, and Rooms hibernate between messages, so an open link that's waiting costs nothing.

JustSend runs in its own Cloudflare account, on the Free plan, with no payment method on file, so nothing can be charged even by mistake, such as a paid product switched on by accident. A separate account also keeps JustSend's daily quota apart from Commit's other apps: a busy day for JustSend can't take down the BubbleBoard installations that live within another account's free limits.

There is no TURN relay. Cloudflare's TURN service needs a card, costs $0.05 per GB after the first 1,000 GB each month, and has no hard spending cap, which is exactly the kind of bill this design rules out. The trade-off is real: when both networks block a direct connection, which by a common rule of thumb happens for roughly 10–20% of pairs, the transfer can't start, and the page says so plainly instead of failing quietly. The senders' browsers report whether the direct connection worked to an anonymous daily counter (`/api/stats`), so this is measured rather than guessed. If it turns out to matter, a relay through the Durable Object can be added later, and it too would fail closed at $0, running out of free quota instead of running up a bill.

The worst that abuse can do is use up the day's free quota, which makes JustSend unavailable until it resets at 00:00 UTC. It can cost availability, never money.
