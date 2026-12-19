# Signaling: the browsers and the Room

The Room is a matchmaker. It lets the host's browser and one sender's browser find each other, forwards the small messages they need to open a direct WebRTC connection, and tells each side when the other comes and goes. It never sees keys, file names, sizes or file contents: everything in a `data` field is either public (the host's public key) or end-to-end encrypted, as [protocol.md](protocol.md) defines. Once the direct connection is open, the Room only keeps the two sockets alive in case they need to reconnect.

This document is the contract between `worker/` (the server) and `src/net/` (the browsers). Change both sides and this file together.

## Connecting

```
GET /api/rooms/{roomId}?role=host|sender&v=1
Upgrade: websocket
```

- `roomId` is 22 base64url characters (`^[A-Za-z0-9_-]{22}$`). The browsers derive it from the link ([protocol.md](protocol.md)); the server only checks the format.
- `role` is `host` or `sender`. `v` is the version of this contract, currently `1`.
- The `Origin` header must be the site's own origin. Local development also accepts `http://localhost:*` and `http://127.0.0.1:*`.

The Worker answers before upgrading:

| Status | When                                                                       |
| ------ | -------------------------------------------------------------------------- |
| `426`  | Not a WebSocket upgrade                                                    |
| `400`  | Malformed `roomId`, `role` or `v`                                          |
| `403`  | Wrong `Origin`                                                             |
| `429`  | Too many rooms created from one address (host only), see [Limits](#limits) |

A browser that gets `429` or `5xx` on the upgrade, or Cloudflare's error 1027, shows "JustSend is busy right now" rather than a generic failure: on the Free plan that is what an exhausted daily quota looks like, and the Room can't say so itself.

## Frames

- Text frames only, each one JSON object with a string `type`. Binary frames close the socket with `1003`.
- A frame is at most 65,536 bytes. Larger closes with `1009`.
- The literal text `ping` is answered with `pong` by the runtime without waking the Room. Browsers send it every 30 seconds so proxies and NATs keep the socket open.
- Anything else that doesn't parse, has an unknown `type`, or comes in the wrong order gets an `error` with code `bad-message` and the socket is closed.

## Host

The host's first frame must be `claim`, within 10 seconds of connecting.

```jsonc
{ "type": "claim", "token": "<43 base64url characters: 32 random bytes>" }
```

- If the room doesn't exist, the Room creates it and stores `SHA-256(token)`.
- If it exists and the token hashes to the stored value, this is the same host coming back (a network blip): the new socket takes over, any older host socket is closed with `4001`, and a sender waiting in the room gets `host-back`.
- If it exists with a different token: `error` `room-taken`, then close.

The Room answers a successful claim with:

```jsonc
{
	"type": "claimed",
	"iceServers": [{ "urls": "stun:stun.cloudflare.com:3478" }],
	"expiresAt": 1766160000000, // ms since epoch: the room's hard end
	"peer": "k3J9xQ2a" // the sender currently in the room, or null
}
```

Then, in any order:

```jsonc
{ "type": "signal", "to": "<peerId>", "data": "<string>" }  // forward to the sender
{ "type": "kick", "peer": "<peerId>" }                       // close that sender (4002)
{ "type": "close" }                                          // end the room for everyone (4000)
```

The host receives:

```jsonc
{ "type": "peer-joined", "peer": "<peerId>" }
{ "type": "peer-left", "peer": "<peerId>" }
{ "type": "signal", "from": "<peerId>", "data": "<string>" }
```

A `signal` addressed to anyone but the current sender is dropped silently (that sender may have just left).

## Sender

A sender's browser connects only after the person has picked files, so link scanners in mail and chat that open the page never occupy the room. Its first frame must be `join`, within 10 seconds.

```jsonc
{ "type": "join" }
```

The Room answers with one of:

```jsonc
{ "type": "joined", "peerId": "k3J9xQ2a", "iceServers": [...], "hostPresent": true }
{ "type": "error", "code": "no-host" }   // no such room, or it has ended
{ "type": "error", "code": "busy" }      // another sender is in the room
```

and tells the host `peer-joined`. After joining, the sender sends and receives:

```jsonc
{ "type": "signal", "data": "<string>" }                   // always to the host
{ "type": "signal", "from": "host", "data": "<string>" }   // from the host
{ "type": "host-left" }                                    // host's socket dropped; it has a grace period to return
{ "type": "host-back" }                                    // host reclaimed the room
```

A sender may also send, once per connection:

```jsonc
{ "type": "report", "event": "ice-failed" }   // the direct connection could not be made
{ "type": "report", "event": "ice-ok" }       // it could
```

These only increment anonymous daily counters ([Stats](#stats)); nothing about the room or the people is kept.

## Errors and closing

```jsonc
{ "type": "error", "code": "<code>", "message": "<for developers, never shown verbatim>" }
```

| Code           | Meaning                                             | Fatal |
| -------------- | --------------------------------------------------- | ----- |
| `bad-message`  | Malformed, unknown, oversized or out-of-order frame | yes   |
| `room-taken`   | `claim` with a token that doesn't match             | yes   |
| `no-host`      | The room doesn't exist or has ended                 | yes   |
| `busy`         | Another sender is already in the room               | yes   |
| `expired`      | The room reached its hard end                       | yes   |
| `host-gone`    | The host didn't come back within the grace period   | yes   |
| `rate-limited` | Too many frames                                     | yes   |

Every fatal error is followed by closing the socket with `4004`. Other close codes:

| Code   | Meaning                                     |
| ------ | ------------------------------------------- |
| `4000` | The host closed the room                    |
| `4001` | Replaced by a newer socket of the same host |
| `4002` | Kicked by the host                          |
| `4003` | The room expired                            |
| `4004` | After a fatal `error` frame                 |
| `1003` | Binary frame                                |
| `1009` | Frame too large                             |

## Limits

| What                      | Limit                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| Hosts per room            | 1 socket (a newer one with the right token replaces it)                                     |
| Senders per room          | 1 at a time (`busy` for others)                                                             |
| Frame size                | 65,536 bytes; `data` at most 60,000 characters                                              |
| Frames per socket         | 120 per minute, 2,000 in total (`rate-limited`)                                             |
| Time to first frame       | 10 seconds                                                                                  |
| Host grace period         | 5 minutes after the host's socket drops without `close`; then `host-gone` and the room ends |
| Room lifetime             | 24 hours from the first `claim`; then `expired`                                             |
| Rooms created per address | 20 per minute (`429`), if the plan offers rate limiting; never stored                       |

## What the Room keeps

- Per socket, in its WebSocket attachment: role, peer id, connection time, frame counters.
- In Durable Object storage, one row: the token hash, when the room was created, and since when the host has been away, if it is.
- Nothing else. No addresses, no room ids in logs, no message contents. The Room must hold no state in memory that it can't rebuild from `getWebSockets()`, the attachments and that row, because it can be evicted from memory at any time while sockets stay open.
- When the room ends, all sockets are closed and the row is deleted with `deleteAll()`.

## ICE servers

The `iceServers` sent in `claimed` and `joined` come from the Worker variable `ICE_SERVERS`, a JSON array of `RTCIceServer`. Production uses Cloudflare's free public STUN, `[{"urls":"stun:stun.cloudflare.com:3478"}]`; local development and tests use `[]`. There is no TURN in v0.1, so no credentials are ever minted or sent.

## Stats

`GET /api/stats` returns the anonymous counters for the last 30 days, oldest first:

```json
{ "days": [{ "date": "2026-12-19", "iceFailed": 3, "iceOk": 41 }] }
```

They answer one question: how often can two networks not connect directly. That decides whether JustSend needs a relay.
