# Signaling: the browsers and the Room

The Room is a matchmaker. It lets the host's browser and one sender's browser find each other, forwards the small messages they need to open a direct WebRTC connection, and tells each side when the other comes and goes. It never sees keys, file names, sizes or file contents: everything in a `data` field is either public (the host's public key) or end-to-end encrypted, as [protocol.md](protocol.md) defines. Once the direct connection is open, the Room only keeps the two sockets alive in case they need to reconnect.

This document is the contract between `worker/` (the server) and `src/net/` (the browsers). Change both sides and this file together.

## Connecting

```
GET /api/rooms/{roomId}?role=host|sender&v=1
Upgrade: websocket
```

- `roomId` is 22 base64url characters (`^[A-Za-z0-9_-]{22}$`). The browsers derive it from the link ([protocol.md](protocol.md)); the server only checks the format.
- `role` is `host` or `sender`. `v` is the version of this contract, currently `1`. Other query parameters are ignored.
- The `Origin` header must equal the origin of the request URL. The pages and the API are always served from the same origin, so this one rule covers local development, previews and custom domains without configuration. A missing `Origin` is refused too; browsers always send it on a WebSocket upgrade.

The Worker answers before upgrading, checking in this order, with a JSON body `{"error": "<code>"}`:

| Status | Code               | When                                                                                    |
| ------ | ------------------ | --------------------------------------------------------------------------------------- |
| `426`  | `upgrade-required` | Not a WebSocket upgrade                                                                 |
| `400`  | `bad-room-id`      | Malformed `roomId`                                                                      |
| `400`  | `bad-role`         | Missing or unknown `role`                                                               |
| `400`  | `bad-version`      | `v` isn't `1`                                                                           |
| `403`  | `bad-origin`       | `Origin` missing or not the request's own                                               |
| `429`  | `rate-limited`     | Too many rooms claimed, or senders connected, from one address, see [Limits](#limits)   |
| `503`  | `capacity`         | A Durable Object couldn't be reached, see [Running out of quota](#running-out-of-quota) |
| `500`  | `internal`         | The deployment is misconfigured (`ICE_SERVERS` isn't a JSON array)                      |

A browser can't read the status of a failed WebSocket upgrade: it only sees the socket close with `1006`. So when a connection fails before `claimed` or `joined`, the browser asks [`GET /api/health`](#health) to tell "busy today" from "offline".

## Health

```
GET /api/health
```

| Answer                                 | Meaning                                                                                                               |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `204`                                  | The Worker and its Durable Objects can serve right now (it makes one cheap call to the Stats object to prove it).     |
| `503` `{"error":"capacity"}`           | The Worker runs, but a Durable Object call failed: a daily Free plan limit is used up. Show "JustSend is busy today". |
| `429`, or Cloudflare's error page 1027 | Cloudflare itself refused: the Worker's own daily requests are used up. Also "busy today".                            |
| No answer (network error)              | The browser is offline, or Cloudflare can't be reached.                                                               |

Each call is one Worker request and one Durable Object request, so browsers call it only after a failed connection, not on a timer. Past 60 calls a minute from one address it answers `204` without the Durable Object call ([Limits](#limits)).

## Frames

- Text frames only, each one JSON object with a string `type`. Fields the Room doesn't know are ignored. Binary frames close the socket with `1003`.
- A frame is at most 65,536 bytes of UTF-8. Larger closes with `1009`.
- The literal text `ping` is answered with `pong` by the runtime without waking the Room, and doesn't count toward the frame limits. Browsers send it every **50 seconds**, see [Keeping the socket open](#keeping-the-socket-open).
- Anything else that doesn't parse, has an unknown `type`, has a malformed field, or comes in the wrong order gets an `error` with code `bad-message` and the socket is closed.

## Host

The host's first frame must be `claim`, within 10 seconds of connecting.

```jsonc
{ "type": "claim", "token": "<43 base64url characters: 32 random bytes>" }
```

- If the room doesn't exist, the Room creates it and stores `SHA-256(token)`. A room that has ended (closed, expired, or its host's grace period over) no longer exists, so the same link can be claimed afresh, by anyone.
- If it exists and the token hashes to the stored value, this is the same host coming back (a network blip): the new socket takes over, any older host socket is closed with `4001`, and the sender in the room, if any, gets `host-back`. This happens on every reclaim, even when the old socket hadn't dropped yet as far as the Room knew (so the sender may get `host-back` without a `host-left` before it). The room keeps its original `expiresAt`.
- If it exists with a different token: `error` `room-taken`, then close.

The Room answers a successful claim with:

```jsonc
{
	"type": "claimed",
	"iceServers": [{ "urls": "stun:stun.cloudflare.com:3478" }],
	"expiresAt": 1766160000000, // ms since epoch: the room's hard end
	"peer": "k3J9xQ2a", // the sender currently in the room, or null
	"returning": true // only when `peer` is the sender the host had before; left out otherwise
}
```

`returning` in `claimed` means the same as in `peer-joined` (below): `peer` is the sender page the host had before, on a new connection it made while the host's socket was away. That happens when both sockets drop at once, as on one shared network that loses its internet for a moment, and the sender gets back first. It needs the Room to have seen the host's socket close: a Room that Cloudflare resets (on a deploy, only one still active when the update's deferral window runs out) may not have, and then the host starts over with a handshake, which is safe. The host keeps a direct connection that is still open with that page, and addresses its signals to the new peer id. The field was added after `claimed` itself: a browser that doesn't know it treats the sender as new and starts a handshake, which is the safe default.

Then, in any order:

```jsonc
{ "type": "signal", "to": "<peerId>", "data": "<string>" }  // forward to the sender
{ "type": "kick", "peer": "<peerId>" }                       // close that sender (4002)
{ "type": "close" }                                          // end the room for everyone (4000)
```

The host receives:

```jsonc
{ "type": "peer-joined", "peer": "<peerId>" }
{ "type": "peer-joined", "peer": "<peerId>", "returning": true }
{ "type": "peer-left", "peer": "<peerId>" }
{ "type": "signal", "from": "<peerId>", "data": "<string>" }
```

- `returning: true` says the sender that joined has the same token as the sender before it: the same page on a new connection, either taking over its own seat or coming back after its old socket closed. After the host reclaims the room, the sender then in it counts as the one before, even if it joined while the host was away; a page that sent before that doesn't. Its direct connection to the host may still be open, so the host keeps a working channel with it rather than starting over. The field is left out otherwise, so the frame is unchanged for every other join, and a browser that doesn't know it treats the join as new.
- "The sender before it" is the last sender that joined while the host was in the room. The Room keeps its token hash in the host socket's attachment, and carries it to the next host socket on a reclaim. When the host's socket drops, the hash also goes into the room's row, in the same write that marks the host away, so a host that comes back after a real drop still knows it; the write that marks the host back removes it from the row. A sender that joins while the host is away doesn't change it, since there is no one to tell and nothing is written for a join.
- A peer id is 8 base64url characters. `to` and `peer` must have that shape or the frame is a `bad-message`.
- A `signal` or `kick` for anyone but the current sender is dropped silently (that sender may have just left or been replaced).
- After a `kick`, the host gets `peer-left` for that sender like after any other departure, including a sender socket the Room closed itself (`rate-limited`, `bad-message`, a binary or oversized frame). A kick only closes the socket: a sender that has the link can join again, and a browser must not reconnect by itself after `4002`.

## Sender

A sender's browser connects only after the person has picked files, so link scanners in mail and chat that open the page never occupy the room. Its first frame must be `join`, within 10 seconds.

```jsonc
{ "type": "join", "token": "<43 base64url characters: 32 random bytes>" }
```

The token is the sender's own, generated once per page (not per connection), mirroring the host's `claim`. It lets a sender whose network changed take its own seat back while its old socket may still linger, half-open, on the server. The Room keeps only `SHA-256(token)`, in the socket's attachment.

The Room answers with one of:

```jsonc
{ "type": "joined", "peerId": "k3J9xQ2a", "iceServers": [...], "hostPresent": true }
{ "type": "error", "code": "no-host" }   // no such room, or it has ended
{ "type": "error", "code": "busy" }      // another sender is in the room
```

- **No sender in the room:** the sender joins and the host gets `peer-joined`.
- **A sender with the same token is in the room:** the new socket takes over. The old one is closed with `4001`, and the host gets `peer-left` for the old peer id, then `peer-joined` for the new one, with `returning: true`. **Every connection gets a new peer id**, so signals still on their way to or from the old connection can't be mistaken for the new one's.
- **A sender with a different token is in the room:** `busy`.
- `hostPresent` is `false` while the host's socket is away within its grace period. The sender then waits for `host-back`.

After joining, the sender sends and receives:

```jsonc
{ "type": "signal", "data": "<string>" }                   // always to the host
{ "type": "signal", "from": "host", "data": "<string>" }   // from the host
{ "type": "host-left" }                                    // host's socket dropped or was closed; it has a grace period to return
{ "type": "host-back" }                                    // host reclaimed the room: start the WebRTC negotiation over
```

A sender's `signal` while the host is away is dropped silently.

A sender may also send, once per connection:

```jsonc
{ "type": "report", "event": "ice-failed" }   // the direct connection could not be made
{ "type": "report", "event": "ice-ok" }       // it could
```

These only increment anonymous daily counters ([Stats](#stats)); nothing about the room or the people is kept. A second `report` on the same connection is ignored, not an error.

## Errors and closing

```jsonc
{ "type": "error", "code": "<code>", "message": "<for developers, never shown verbatim>" }
```

| Code           | Meaning                                                                                     | Fatal |
| -------------- | ------------------------------------------------------------------------------------------- | ----- |
| `bad-message`  | Malformed, unknown or out-of-order frame, or no first frame within 10 seconds               | yes   |
| `room-taken`   | `claim` with a token that doesn't match                                                     | yes   |
| `no-host`      | The room doesn't exist or has ended                                                         | yes   |
| `busy`         | Another sender is already in the room                                                       | yes   |
| `expired`      | The room reached its hard end                                                               | yes   |
| `host-gone`    | The host didn't come back within the grace period; the room has ended                       | yes   |
| `rate-limited` | Too many frames in a minute on this socket                                                  | yes   |
| `capacity`     | The Room couldn't complete the step, most likely because a daily Free plan limit is used up | yes   |

Every fatal error is followed by closing the socket with `4004`, except `expired`, which closes with `4003`. Other close codes:

| Code   | Meaning                                                         |
| ------ | --------------------------------------------------------------- |
| `4000` | The host closed the room                                        |
| `4001` | Replaced by a newer socket with the same token (host or sender) |
| `4002` | Kicked by the host                                              |
| `4003` | The room expired (after an `expired` error)                     |
| `4004` | After any other fatal `error` frame                             |
| `1003` | Binary frame                                                    |
| `1009` | Frame too large                                                 |

**Reconnecting.** A browser whose socket closes with `1006` or `1001` (network change, sleep) reconnects with the same token: the host with `claim`, the sender with `join`. On `4000`, `4001`, `4002`, `4003` or `4004` it does not reconnect by itself: the room has ended, another tab or connection of the same person has taken over, or the Room said why in the `error` before. The one exception is `rate-limited`: it ends only that socket, not the room, so the browser reconnects with the same token after a backoff, and the host keeps its link. A connection that fails before it opens is checked with [`/api/health`](#health). Once a browser has been in the room, a health check that says busy doesn't end the client either: it keeps trying, about once a minute, while its direct connection, if open, carries on. Whether to wait is the page's choice: a send page with no open direct connection stops at once on busy and after 3 minutes otherwise, since nothing can move without the Room ([architecture.md](architecture.md#when-something-drops)).

**Staying under the frame limit.** A handshake costs the host about six frames (`hello`, `accept`, the sealed answer and ICE candidates), so the limit allows about twenty a minute. The host never answers joins faster than it can afford: it starts at most a few handshakes in a burst and then one every few seconds, and when it holds back, it starts one later only with the sender in the room at that moment. A script joining and leaving over and over gets a handful of `hello`s a minute, and the sender who stays gets its own within seconds.

## Limits

| What                      | Limit                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| Hosts per room            | 1 socket (a newer one with the right token replaces it)                                              |
| Senders per room          | 1 at a time (`busy` for others; a newer one with the same token replaces it)                         |
| Frame size                | 65,536 bytes; `data` at most 60,000 characters                                                       |
| Frames per socket         | 120 per minute, a fixed window from the first frame of each minute (`rate-limited`); no lifetime cap |
| Time to first frame       | 10 seconds                                                                                           |
| Host grace period         | 5 minutes after the host's socket drops or the Room closes it, without `close`; then `host-gone`     |
| Room lifetime             | 24 hours from the first `claim`; then `expired`                                                      |
| Rooms created per address | 20 host upgrades per minute (`429`)                                                                  |
| Senders per address       | 30 sender upgrades per minute (`429`)                                                                |
| Health checks per address | 60 per minute; past that, `204` without asking the Durable Object                                    |
| Stats reads per address   | 10 per minute (`429`)                                                                                |

**Per-address limits.** The last four rows use Workers' [rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) (`HOST_UPGRADES`, `SENDER_UPGRADES`, `HEALTH_CHECKS` and `STATS_READS` in `wrangler.jsonc`), one counter per kind of request, so running out of one never affects another. Requests from the loopback address, which only local development and the tests make (Cloudflare never reports one for a visitor), aren't limited.

- **What an address is.** All of an IPv4 address, or the first 64 bits of an IPv6 address: ISPs hand out IPv6 at least a /64 at a time, so one machine could otherwise rotate through endless fresh addresses. An IPv4-mapped IPv6 address counts as its IPv4 address.
- **Nothing is stored.** The key is a SHA-256 hash of the address from `CF-Connecting-IP`, so not even the limiter gets the address itself. The binding keeps its counts in memory at each Cloudflare location. Cloudflare lists no price for it: the request that calls it is the only thing counted, and on a Free plan account with no card nothing can be billed anyway.
- **Approximate by design.** Each Cloudflare location counts on its own, and counts catch up in the background, so a burst can briefly pass a limit. The limits slow a script down; they can't stop a determined one with many addresses.
- **They spare the Durable Objects, not the Worker.** Every request to `/api/*` runs the Worker and counts toward its 100,000 daily requests, a refused one included, so no limit inside the Worker protects that quota. What a refused request never reaches is the Durable Object work behind it: a Room, its frames, the Stats object's rows, and their duration. A limit is checked after a request's format, so malformed requests never count.

**Why these numbers.** They are per minute and per address, and an office or a mobile carrier can put many people behind one address, so each leaves room for that:

- **Hosts, 20.** A page claims a room once per link and again after each dropped connection, with a backoff of 1, 2, 4, 8, 16 and then 30 seconds: at most six tries in a minute. Twenty covers a few people making links at once, and caps an empty-room script at 28,800 rooms a day from one address.
- **Senders, 30.** A page connects once per Send, and reconnects on the same backoff. Senders outnumber hosts behind an office address, so their limit is higher. It also blunts a script that joins its own room again and again to skew the [daily counts](#stats), which accept one report per connection.
- **Health, 60.** Pages ask `/api/health` only after a socket failed to open, once per failed try, so about one call per connection attempt. Past the limit the Worker answers `204` without the Durable Object call, never `429` or `503`, which the pages read as "busy today" for the rest of the day; an address over its limit is only busy for the rest of the minute. The page then tries its socket again, and a minute later health asks the Durable Object again.
- **Stats, 10.** No page reads `/api/stats`. It's for whoever runs the site, who needs a few reads a day.

## Deadlines

The Room has one alarm, and it is only moved when the deadline it guards actually changes, because every `setAlarm()` is a row written and every alarm that rings is a request. Deadlines that nobody needs to hear about at that moment are instead enforced at the next event (a frame, a connection, a socket closing, or the alarm), which costs nothing:

| Deadline                         | Enforced by                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Room lifetime (24 hours)         | The alarm, always: idle sockets must be closed and the row deleted. Set once, at the first `claim`.                                                                                                                                                                                                                                                                                                                        |
| Host grace period (5 minutes)    | The alarm, set when the host's socket drops (or the Room closes it, as for `rate-limited`) and moved back to the hard end when it returns: a sender in the room must be told `host-gone`, and with nobody there the row must still be deleted when the link ends. Also at the next event, if that comes first: a sender who joins after the grace period gets `no-host`, and a host who claims after it starts a new room. |
| Time to first frame (10 seconds) | At the next event, including the late socket's own first frame (`bad-message`). Such a socket holds no seat, so waiting costs nothing.                                                                                                                                                                                                                                                                                     |

## What the Room keeps

- Per socket, in its WebSocket attachment: role, whether it has claimed or joined, connection time, this minute's frame count, for a sender its peer id, `SHA-256(token)` and whether it has reported, and for the host the last sender's `SHA-256(token)` (for `returning`).
- In Durable Object storage, one row: the host's token hash, when the room was created and ends, and since when the host has been away, if it is, with the last sender's `SHA-256(token)` while it is. It is written when the room is created, when the host leaves and when it comes back, never for a message.
- Nothing else. No addresses, no room ids in logs, no message contents. The Room holds no state in memory: it reads the sockets (`getWebSockets()`), their attachments and that row at every event, because it can be evicted from memory at any time while sockets stay open.
- When the room ends, all sockets are closed and the row and the alarm are deleted (`deleteAll()`). That includes a host that leaves with nobody sending: the row goes when its grace period ends.

## Keeping the socket open

Cloudflare closes a WebSocket after a while with no data in either direction (commonly about 100 seconds), and so can proxies and NATs on the way. The browsers send `ping` every **50 seconds**, which keeps them well inside that. Chrome throttles timers in tabs hidden for a while to one wake-up a minute, which stretches any interval under 60 seconds to 60 at most; an interval of 60 seconds or more could stretch towards 120 and be cut off. A browser that gets no `pong` within two intervals treats the socket as dead and reconnects.

Cloudflare documents that auto-responses cost no duration, but not whether the incoming `ping` counts as a request. This contract assumes it does, as an incoming WebSocket message at 20 to 1: one socket pinging every 50 seconds for a day is 1,728 messages, or about 86 of the Free plan's 100,000 daily Durable Object requests. A host waiting a whole day costs that; a sender only pings during its transfer.

## Running out of quota

On the Workers Free plan, going over a daily limit refuses requests until 00:00 UTC; nothing is billed ([decisions.md](decisions.md)).

- **Worker requests** (100,000 a day): Cloudflare answers itself, with error 1027, before the Worker runs. Static pages are not affected.
- **Durable Object requests, duration or storage**: the Worker's call to the Room or the Stats object fails. Cloudflare doesn't document the exact error for these, so the Worker answers every failure to reach a Durable Object with `503 {"error":"capacity"}`, and never passes on what the error said.
- **Rows written** (100,000 a day) or **stored data** (5 GB): storage writes fail inside the Room. A `claim` or `join` that can't be completed gets the fatal `error` `capacity`.

## ICE servers

The `iceServers` sent in `claimed` and `joined` come from the Worker variable `ICE_SERVERS`, a JSON array of `RTCIceServer`. Production uses Cloudflare's free public STUN, `[{"urls":"stun:stun.cloudflare.com:3478"}]`; local development and tests use `[]`. There is no TURN in v0.1, so no credentials are ever minted or sent.

## Stats

`GET /api/stats` returns the anonymous counters for the last 30 days (UTC dates, today included), oldest first, with `Cache-Control: public, max-age=300`. Days without reports are left out.

```json
{ "days": [{ "date": "2026-12-19", "iceFailed": 3, "iceOk": 41 }] }
```

They answer one question: how often can two networks not connect directly. That decides whether JustSend needs a relay. The Room passes each sender connection's one `report` to the single Stats object, named `global`, which keeps a row per day and deletes rows older than 30 days.

## Other addresses

Every other address under `/api/` answers `404 {"error":"not-found"}`; `/api/health` and `/api/stats` answer `405 {"error":"method-not-allowed"}` to anything but `GET` and `HEAD`. All `/api/*` answers carry `Cache-Control: no-store` (except `/api/stats`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, a `Content-Security-Policy` of `default-src 'none'; frame-ancestors 'none'`, and same-origin `Cross-Origin-Resource-Policy` and `Cross-Origin-Opener-Policy`. There is no CORS: only the site's own pages may call the API.
