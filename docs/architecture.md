# Architecture

JustSend is a static site with a small Worker beside it. The pages do all the real work in the browser. The Worker only introduces the two browsers to each other, and it never sees a file or a key.

## The pieces

| Where        | What it does                                                                                                                                                                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/core/`  | The protocol ([protocol.md](protocol.md)): the link, the post-quantum handshake, sealed signals, encrypted framing, and the sender and receiver sessions with receipts and resume. No timers, no DOM, no network: it talks to a `Transport` and a `Sink`.          |
| `src/net/`   | The browser's side of the network. `SignalingClient` holds one WebSocket to the Room and reopens it with the same token. `PeerLink` makes one `RTCPeerConnection` and data channel per handshake. `DataChannelTransport` adapts the channel to core's `Transport`. |
| `src/files/` | Where received files go: `FolderSink` writes into a folder the person picked; `BrowserSink` keeps them in the browser's private storage (OPFS, written by a Worker) until the person saves them.                                                                   |
| `src/app/`   | One controller per page (`receive.ts`, `send.ts`) that connects all of the above to the UI, plus pure helpers tested in Node: which problem to show for which failure, how to turn session snapshots into what the UI draws, backoff, and speed.                   |
| `src/ui/`    | Draws whatever `ReceiveView` or `SendView` it is given and reports clicks as actions ([view.ts](../src/ui/view.ts)). It knows nothing about connections.                                                                                                           |
| `worker/`    | Answers `/api/*`. One Room Durable Object per link relays signaling messages ([signaling.md](signaling.md)); a Stats object counts anonymous daily totals.                                                                                                         |

The entry files `src/receive.ts` and `src/send.ts` create the UI and hand it to the controller. With `?mock` in development, they show the UI's mock states instead.

## A transfer, from link to receipt

```
Host (receive page)            Room (Worker)              Sender (send page)
───────────────────            ─────────────              ──────────────────
Create link: pick folder,
make identity keys, link
= origin/to#v1.<pin>.<room>
claim(token) ───────────────▶  claimed
                                                ◀──────── join(token)   (only when Send is pressed)
                     peer-joined ◀─ ─ ─ ─ ─ ─   joined ─ ─▶
hello ──────────── signal ─────────────────── signal ───▶ check pin, make init
      ◀─────────── signal ─────────────────── signal ──── init
accept ─────────── signal ─────────────────── signal ───▶ both now hold fresh keys
      ◀═══ sealed offer, ICE candidates, answer (relayed by the Room, unreadable to it) ═══▶
◀══════════════════ RTCDataChannel, direct between the browsers ════════════════════▶
      ◀──────────── manifest ───── ready ───── encrypted chunks ───── acks ─────▶
      ──────────── file-done per file ─────── batch-done ─────────────────────▶ Delivered
```

The pin in the link's fragment is the host's public key fingerprint; it never reaches the server. The sender refuses a `hello` whose keys don't match it, so the Room can't put itself in the middle. Every SDP description and ICE candidate is sealed with the handshake's keys before it goes through the Room.

The host always starts a handshake: when a sender joins, when the Room's `claimed` names a sender it has no working connection with, and when its connection to a sender that is still in the room dies. A newer `hello` always replaces an older one. Each handshake makes a brand-new `RTCPeerConnection`, with the sender making the offer. When its channel opens, the session is detached from the old transport and attached to the new one with that handshake's keys. A connection's keys are never reused.

A file is delivered when its `file-done` receipt arrives, and the batch when `batch-done` does. The host sends them only once the bytes are written. Nothing on the send page says "done" before then.

## Where state lives

**Host (receive page), in memory.** The link's identity keys and token (lost on reload, which ends the link). One `ReceiverSession` for the link's whole life: it holds the batch being received and how far each file is written. The `SignalingClient`, the current `PeerLink`, and the rows of earlier batches. Files themselves are in the picked folder or in OPFS. OPFS files stay there until they are cleared, or until the tab is gone: the next page load deletes any storage folder that no open tab holds (`purgeLeftovers`).

**Sender (send page), in memory.** The parsed link, one token for the page's life (so reconnections are the same sender), the picked `File` objects, and the `SenderSession` for the current batch, which knows what the host has acknowledged. Files are read straight from disk with `File.slice()`, a chunk at a time.

**Room (Worker).** Which token is the host and which sender connection is current, the expiry, and nothing about files. See [signaling.md](signaling.md).

## When something drops

| What dropped                                                                                    | What happens                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A WebSocket (code 1006 or 1001: network change, sleep)                                          | `SignalingClient` reopens it with the same token, with backoff. The data channel, if open, carries on undisturbed.                                                                                                                                                                                                                                               |
| A WebSocket that went silent                                                                    | A `ping` goes out every 50 seconds. Two intervals without hearing anything count as a dead socket, which is then reopened.                                                                                                                                                                                                                                       |
| A WebSocket that never got `claimed` or `joined`                                                | The page asks `/api/health`: 429 or 503 means the free plan is used up for today (resets at UTC midnight); no answer means offline; otherwise it retries a few times and then says something went wrong.                                                                                                                                                         |
| A close with code 4000–4004                                                                     | Final: the link was closed, replaced, kicked, or expired. No reconnection. Each page shows why.                                                                                                                                                                                                                                                                  |
| The first connection never opens                                                                | 25 seconds after the handshake's `accept` (`CONNECT_TIMEOUT_MS`), or at once if ICE fails, both pages say they can't connect. There is no relay server, so some network pairs can't connect at all; the sender reports `ice-failed` so the daily counters show how common that is.                                                                               |
| A working connection dies (ICE failed, disconnected for over 10 seconds, or the channel closed) | Both pages show "reconnecting". The sender rejoins the room with the same token (a new connection to the Room, which tells the host), and the host answers with a fresh `hello`. After the new handshake, the session resumes from the last chunk the host durably wrote ([protocol.md §11](protocol.md#11-resume)). Retries back off, up to 3 minutes in total. |
| Reconnecting gave up                                                                            | The sender shows that the connection was lost, with Try again. The host shows a notice and keeps its link open, so the sender can try again.                                                                                                                                                                                                                     |
| Either person stops                                                                             | Core sends `cancel`; the other page shows who stopped. Closing the link ends the room for everyone, and the host keeps the files already received.                                                                                                                                                                                                               |
| A protocol error                                                                                | The session fails closed and can't be resumed. The page shows "something went wrong" with the error code as the detail.                                                                                                                                                                                                                                          |

Core has no timers. Noticing a dead connection is `PeerLink`'s job, because a locally closed `RTCPeerConnection` fires no event; it also checks once a second. Deciding what to do about it is the controller's job.
