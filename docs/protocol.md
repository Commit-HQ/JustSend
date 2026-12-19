# The JustSend protocol, version 1

This is the complete wire protocol between a JustSend **host** (the person receiving files) and a **sender**. It is written so that a second implementation, for example a native receiver in Go, can interoperate byte for byte. The reference implementation is `src/core/`, and its known-answer vectors are in [`src/core/vectors/v1.json`](../src/core/vectors/v1.json). When this document and the code disagree, that is a bug in one of them.

The server side of signaling (the Room) is specified in [signaling.md](signaling.md). The Room only forwards opaque strings; everything in this document is end to end between the two browsers.

**Contents:** [Overview](#1-overview) · [Notation](#2-notation) · [Link](#3-the-link-and-the-room-id) · [Handshake](#4-the-handshake) · [Key schedule](#5-the-key-schedule) · [Sealed signaling](#6-sealed-signaling) · [Data channel framing](#7-data-channel-framing) · [File STREAM](#8-the-file-stream) · [Control messages](#9-control-messages) · [Batches, flow control, receipts](#10-batches-flow-control-and-receipts) · [Resume](#11-resume) · [Cancel and errors](#12-cancel-and-errors) · [Limits](#13-limits) · [Versioning](#14-versioning-and-the-verification-code-slot) · [Test vectors](#15-test-vectors) · [Threat model](#16-threat-model)

## 1. Overview

1. The host generates an X-Wing key pair and a 16-byte random secret, and builds a link `https://<site>/to#v1.<pin>.<secret>`. The pin is a hash of the public key. The host derives a room id from the pin and the secret, and waits in that Room.
2. The sender opens the link. Its browser derives the same room id and joins the Room.
3. Through the Room, the host sends `hello` (its public key and a fresh nonce). The sender checks the key against the pin, encapsulates to it with HPKE, mixes the link secret into the result, and answers `init` with a key confirmation. The host checks the confirmation and answers `accept` with its own. Both now share a session secret that only holders of the link can compute, and that is fresh for every handshake.
4. The two browsers exchange WebRTC offer, answer and ICE candidates through the Room, sealed under keys from the session secret, and open one ordered, reliable data channel directly to each other.
5. On that channel the sender announces a batch of files (a manifest), the host's storage says whether it fits, and the files stream through, each under its own key, with acknowledgements that bound memory on both sides and receipts that the sender shows as "Delivered".
6. If the channel dies, both sides run a fresh handshake on a new channel and continue from the exact chunk the host durably wrote.

## 2. Notation

- All integers are unsigned and **big-endian**. `u8`, `u16`, `u32`, `u64` are 1, 2, 4 and 8 bytes. `u88` is 11 bytes and `u96` is 12 bytes.
- `‖` is byte concatenation. `len(x)` is a length in bytes. `x[a:b]` is bytes `a` (inclusive) to `b` (exclusive).
- **Strings** are UTF-8. Labels are ASCII.
- **base64url** is RFC 4648 §5 with no padding. Decoders are strict: only `A–Z a–z 0–9 - _`, no `=`, length mod 4 never 1, and the unused low bits of the last character must be zero (so every byte string has exactly one encoding).
- A JavaScript implementation keeps every `u64` that represents a count, size or index at or below 2^53 − 1 and treats anything larger as a protocol violation. Other implementations must do the same, so both sides agree on what is valid.

### 2.1 The labeled encoding

Every hash input and every key derivation in the protocol uses one encoding, so no two purposes can ever produce the same input:

```
encode(purpose, f1, …, fn) = u32(len(L)) ‖ L ‖ u32(len(f1)) ‖ f1 ‖ … ‖ u32(len(fn)) ‖ fn
    where L = ASCII("JustSend v1 " ‖ purpose)
```

On top of it:

```
LH(purpose, f1, …, fn)            = SHA-256(encode(purpose, f1, …, fn))                         32 bytes
KDF(salt, ikm, purpose, f1, …, fn) = HKDF-SHA256(salt, ikm, info = encode(purpose, f1, …, fn), L = 32)
```

`HKDF-SHA256` is RFC 5869 (extract, then expand). An empty `salt` is the zero-length string, which RFC 5869 defines as 32 zero bytes. For example `encode("pin", pk)` is `00000010 ‖ "JustSend v1 pin" ‖ 000004c0 ‖ pk`.

The purposes used in version 1, all listed in one place so none is reused:

| Purpose             | Used as                      | Section |
| ------------------- | ---------------------------- | ------- |
| `pin`               | LH: the pin                  | 3       |
| `room`              | LH: the room id              | 3       |
| `hpke info`         | HPKE `info`                  | 4.3     |
| `export`            | HPKE exporter context        | 4.3     |
| `transcript`        | LH: the transcript hash      | 5       |
| `session`           | KDF: the session secret      | 5       |
| `sender confirm`    | KDF: sender confirmation key | 5       |
| `host confirm`      | KDF: host confirmation key   | 5       |
| `signal s2h`        | KDF: sender→host signal key  | 5       |
| `signal h2s`        | KDF: host→sender signal key  | 5       |
| `control s2h`       | KDF: sender→host control key | 5       |
| `control h2s`       | KDF: host→sender control key | 5       |
| `file base`         | KDF: base for file keys      | 5       |
| `verification code` | KDF: reserved for v0.2       | 14      |
| `file`              | KDF: one file's STREAM key   | 8       |

## 3. The link and the room id

```
<origin>/to#v1.<pin>.<secret>
```

| Part     | Bytes | Characters | Definition                                                       |
| -------- | ----- | ---------- | ---------------------------------------------------------------- |
| `v1`     | –     | 2          | The protocol version, literally `v1`.                            |
| `pin`    | 32    | 43         | `LH("pin", pk)`, where `pk` is the host's 1,216-byte X-Wing key. |
| `secret` | 16    | 22         | 16 bytes from a cryptographically secure random generator.       |
| room id  | 16    | 22         | `LH("room", pin, secret)[0:16]`. Not part of the link: derived.  |

`pin`, `secret` and the room id are base64url. The room id always matches `^[A-Za-z0-9_-]{22}$`, as [signaling.md](signaling.md) requires.

Everything after `#` is a URL fragment: browsers never send it in any HTTP request, so the link never reaches the server. The server never learns the secret: it sees the room id, from which the secret can't be recovered. The pin isn't secret, though. It is a hash of the host's public key, and the server relays that key in `hello` ([§4](#4-the-handshake)), so it can compute the pin. That's harmless: the pin only lets the sender check it has the right key, and knowing it lets no one send files or read them.

**Parsing** is strict and never throws. The fragment (with or without its leading `#`) must be exactly `v1.` followed by 43 base64url characters, `.`, and 22 base64url characters. Anything else is rejected with a typed error, checked in this order:

| Error                 | When                                                                           |
| --------------------- | ------------------------------------------------------------------------------ |
| `missing`             | No fragment, or an empty one.                                                  |
| `malformed`           | Longer than 128 characters, not three `.`-separated parts, or not `v<digits>`. |
| `unsupported-version` | A well-formed `v<digits>` other than `v1`.                                     |
| `bad-length`          | `pin` is not 43 characters or `secret` not 22.                                 |
| `bad-alphabet`        | A character outside the base64url alphabet.                                    |
| `non-canonical`       | The last character has non-zero unused bits.                                   |

## 4. The handshake

### 4.1 Messages through the Room

Every message the browsers exchange through the Room is the base64url encoding of one binary message, put in the Room's `data` field. A `data` string is at most **60,000 characters**; a receiver rejects a longer one before decoding it. Every binary message starts with the same two bytes:

| Offset | Size | Field                                                           |
| ------ | ---- | --------------------------------------------------------------- |
| 0      | 1    | `version`, `0x01`                                               |
| 1      | 1    | `type`: `0x01` hello, `0x02` init, `0x03` accept, `0x10` signal |

A message with another version is rejected as `unsupported-version`, and one with an unknown type, a wrong length, or bad base64url as `bad-message`.

### 4.2 Messages

**hello** (host → sender), `1254 + E` bytes:

| Offset | Size | Field                                                                              |
| ------ | ---- | ---------------------------------------------------------------------------------- |
| 0      | 1    | version `0x01`                                                                     |
| 1      | 1    | type `0x01`                                                                        |
| 2      | 2    | `flags`, u16. `0` in v1. See [§14](#14-versioning-and-the-verification-code-slot). |
| 4      | 32   | `nonce`: 32 fresh random bytes                                                     |
| 36     | 1216 | `pk`: the host's X-Wing public key                                                 |
| 1252   | 2    | `E`: extension length, u16, at most 1,024                                          |
| 1254   | E    | `extensions`: empty in v1                                                          |

**init** (sender → host), `1190 + E` bytes. Everything before the confirmation is called `initBody`:

| Offset   | Size | Field                                             |
| -------- | ---- | ------------------------------------------------- |
| 0        | 1    | version `0x01`                                    |
| 1        | 1    | type `0x02`                                       |
| 2        | 2    | `flags`, u16. `0` in v1.                          |
| 4        | 32   | `nonce`: the host nonce from the hello it answers |
| 36       | 1120 | `enc`: the HPKE encapsulation                     |
| 1156     | 2    | `E`: extension length, u16, at most 1,024         |
| 1158     | E    | `extensions`: empty in v1                         |
| 1158 + E | 32   | `senderConfirm`                                   |

**accept** (host → sender), 34 bytes:

| Offset | Size | Field          |
| ------ | ---- | -------------- |
| 0      | 1    | version `0x01` |
| 1      | 1    | type `0x03`    |
| 2      | 32   | `hostConfirm`  |

### 4.3 What each side does

**Host, to start a handshake:** pick a fresh 32-byte `nonce` and send `hello`. Starting a new handshake abandons any earlier one; the host remembers only the latest nonce.

**Sender, on hello:**

1. Parse it. Abandon any handshake in progress (a new hello always wins).
2. Check `LH("pin", pk) == pin` from the link. If not, abort with `pin-mismatch`. This is what stops the server, which relays the hello, from substituting its own key.
3. Run HPKE (RFC 9180) **base mode**, single-shot setup, with the suite:

   | Parameter | Value                                     |
   | --------- | ----------------------------------------- |
   | KEM       | X-Wing (ML-KEM-768 + X25519), id `0x647a` |
   | KDF       | HKDF-SHA256, id `0x0001`                  |
   | AEAD      | Export-only, id `0xFFFF`                  |
   | `info`    | `encode("hpke info", [0x01], pin, nonce)` |

   `(enc, ctx) = SetupBaseS(pk, info)`, then `exported = ctx.Export(encode("export"), 32)`.

4. Build `initBody` with the host's `nonce`, `enc`, `flags = 0` and no extensions, and run the [key schedule](#5-the-key-schedule).
5. Send `init = initBody ‖ HMAC-SHA256(senderConfirmKey, TH)`.

**Host, on init:**

1. Parse it. If `nonce` is not the latest hello's nonce, it answers an older hello: report `stale-handshake` and otherwise ignore it. If a session was already established from the latest hello, report `unexpected-message`.
2. `ctx = SetupBaseR(enc, sk, info)` with the same `info`, and `exported = ctx.Export(encode("export"), 32)`. If decapsulation fails, report `confirmation-failed` (the same error as a bad confirmation, so nothing more is revealed).
3. Run the key schedule and verify `senderConfirm` against `HMAC-SHA256(senderConfirmKey, TH)` in constant time. On failure report `confirmation-failed`, send nothing, and keep waiting; the app kicks that peer.
4. Send `accept` with `hostConfirm = HMAC-SHA256(hostConfirmKey, TH)`. The session is established.

**Sender, on accept:** verify `hostConfirm` in constant time. On failure report `confirmation-failed`. On success the session is established.

The X-Wing private key is the 32-byte decapsulation seed of the X-Wing draft (`draft-connolly-cfrg-xwing-kem`, which defines `GenerateKeyPairDerand(seed)`); a host generates it from random bytes. JustSend never uses HPKE's `DeriveKeyPair`, whose definition for X-Wing has changed between drafts.

### 4.4 Why this is enough

- **The sender knows it reached the real host:** it encapsulates only to a key whose hash is in the link, and only that host can decapsulate.
- **The host knows the sender holds the link:** the session secret is HKDF with the link secret as salt. The server sees the public key and could encapsulate to it itself, but without the secret it can't compute the confirmation key.
- **No replay:** the host's fresh nonce is in `info` and in the transcript, so an `init` recorded from an earlier handshake fails confirmation against a new `hello`.
- **No tampering in transit:** the transcript hash covers all of `hello` and `initBody` (flags, extensions, nonce, key and `enc`), and both confirmations are over it.

### 4.5 Handshakes at any time

A new handshake can start whenever the host sends a new `hello`: after a lost connection, before resuming, or because the app wants fresh keys. The sender always abandons the older handshake when a new `hello` arrives, and the host only answers `init`s for its latest nonce. Every handshake yields completely fresh keys, and an established session's keys are never reused for a second data channel attachment.

## 5. The key schedule

Both sides compute, from `hello` (the exact bytes sent), `initBody`, the link `secret` and `exported`:

```
TH       = LH("transcript", hello, initBody)
session  = KDF(salt = secret, ikm = exported, "session", TH)

senderConfirmKey = KDF("", session, "sender confirm")
hostConfirmKey   = KDF("", session, "host confirm")
signalS2H        = KDF("", session, "signal s2h")
signalH2S        = KDF("", session, "signal h2s")
controlS2H       = KDF("", session, "control s2h")
controlH2S       = KDF("", session, "control h2s")
fileBase         = KDF("", session, "file base")
verificationKey  = KDF("", session, "verification code")      reserved, §14
```

`""` is the empty salt. Every value is 32 bytes. The confirmation keys are HMAC-SHA256 keys; the signal and control keys are AES-256-GCM keys; `fileBase` is HKDF input for [file keys](#8-the-file-stream). Each direction has its own key, so a message can't be reflected back to its sender.

## 6. Sealed signaling

After the handshake, everything the browsers send through the Room to set up WebRTC is sealed: the SDP offer and answer, ICE candidates and end-of-candidates. The payload is opaque to this protocol; the app fills it (JustSend's app uses UTF-8 JSON `{"kind": …}`).

**signal**, `26 + P` bytes for a payload of `P` bytes, at most 44,000:

| Offset | Size   | Field                          |
| ------ | ------ | ------------------------------ |
| 0      | 1      | version `0x01`                 |
| 1      | 1      | type `0x10`                    |
| 2      | 8      | `counter`, u64                 |
| 10     | P + 16 | AES-256-GCM ciphertext and tag |

- Key: `signalS2H` from the sender, `signalH2S` from the host.
- Nonce: `u96(counter)`. AAD: the 10-byte header.
- Each direction's counter starts at 0 for every handshake and goes up by one per message.
- The receiver accepts only the **exact next** counter, since the WebSocket is ordered: a smaller one is `replayed`, a larger one `out-of-order`, and a failed tag `auth-failed`. A rejected message doesn't advance the counter.

So the server can't inject its own SDP (and with it its own DTLS fingerprint) to put itself in the middle of the data channel, and only someone holding the link ever learns the host's network candidates: an IP address is revealed only to a link holder.

## 7. Data channel framing

The browsers open **one ordered, reliable** data channel (the app labels it `justsend/1`). Every message on it is one binary frame of at most **65,536 bytes**, all headers and tags included. The app checks this against `RTCSctpTransport.maxMessageSize` before starting.

The first byte says what a frame is:

| `kind` | Frame   | Direction     |
| ------ | ------- | ------------- |
| `0x01` | control | both          |
| `0x02` | data    | sender → host |

A frame of any other kind, longer than 65,536 bytes, or shorter than its header plus a tag is `bad-frame`.

**Control frame:**

| Offset | Size   | Field                                                                       |
| ------ | ------ | --------------------------------------------------------------------------- |
| 0      | 1      | kind `0x01`                                                                 |
| 1      | 8      | `counter`, u64                                                              |
| 9      | M + 16 | AES-256-GCM ciphertext of a [control message](#9-control-messages), and tag |

- Key: `controlS2H` from the sender, `controlH2S` from the host. Nonce: `u96(counter)`. AAD: the 9-byte header.
- Counters start at 0 per direction per attachment (a fresh handshake) and the receiver accepts only the exact next one, as for signals.
- `1 ≤ M ≤ 65,511`.

**Data frame:**

| Offset | Size   | Field                                                         |
| ------ | ------ | ------------------------------------------------------------- |
| 0      | 1      | kind `0x02`                                                   |
| 1      | 4      | `fileIndex`, u32: position in the manifest                    |
| 5      | 8      | `chunkIndex`, u64                                             |
| 13     | 1      | `flags`: `0x01` if this is the file's last chunk, else `0x00` |
| 14     | C + 16 | AES-256-GCM ciphertext of the chunk, and tag                  |

The receiver rejects any other `flags` value as `bad-frame`.

## 8. The file STREAM

Each file is one STREAM (as in age): a sequence of chunks under one key, where the nonce is a counter and a last-chunk flag.

```
fileKey  = KDF("", fileBase, "file", transferId, u32(fileIndex))
nonce    = u88(chunkIndex) ‖ u8(last ? 1 : 0)
AAD      = the 14-byte data frame header
```

- **Chunk size:** `CHUNK = 65,472` bytes, so a full data frame is 14 + 65,472 + 16 = 65,502 bytes.
- A file of `size` bytes has `n = max(1, ceil(size / CHUNK))` chunks. Chunk `i < n − 1` holds `CHUNK` bytes from offset `i × CHUNK`; the last chunk holds the remaining `size − (n − 1) × CHUNK` bytes and has the last flag set. A file whose size is an exact multiple of `CHUNK` ends with a full last chunk, not an extra empty one. **An empty file is one empty last chunk.**
- **The receiver computes everything itself.** It knows each file's size from the manifest, so for the next frame it knows the file index, the chunk index, whether it is last, and its exact length. A frame whose header disagrees is `out-of-order` (wrong index) or `bad-frame` (wrong flag or length); a frame that fails the tag is `auth-failed`. Reordered, dropped, duplicated, truncated or modified chunks, and anything appended after a last chunk, therefore all fail the session closed, and **no byte reaches storage before its tag verifies**.
- There is deliberately no whole-file hash: WebCrypto has no streaming digest, and STREAM already authenticates every chunk, their order and the file's end.
- Since every key is per handshake, per batch and per file, and the counter never repeats within one, no key ever sees the same nonce twice. A resumed file continues under a _new_ `fileBase`.

AES-GCM's bound for one key, about (blocks)² / 2^128, stays below 2^−30 even for the largest allowed file (2^53 − 1 bytes, 2^49 blocks).

## 9. Control messages

A control message's first byte is its type. `transferId` is the batch's random 16-byte id. Trailing bytes after the last field are a protocol violation.

| Type   | Message            | Direction     | Body after the type byte                               |
| ------ | ------------------ | ------------- | ------------------------------------------------------ |
| `0x01` | `manifest`         | sender → host | see below                                              |
| `0x02` | `ready`            | host → sender | `transferId` (16)                                      |
| `0x03` | `refuse`           | host → sender | `transferId` (16) ‖ `reason` u8 ‖ `available` u64      |
| `0x04` | `ack`              | host → sender | `transferId` (16) ‖ `fileIndex` u32 ‖ `chunks` u64     |
| `0x05` | `file-done`        | host → sender | `transferId` (16) ‖ `fileIndex` u32                    |
| `0x06` | `batch-done`       | host → sender | `transferId` (16)                                      |
| `0x07` | `resume`           | sender → host | `transferId` (16)                                      |
| `0x08` | `resume-from`      | host → sender | `transferId` (16) ‖ `fileIndex` u32 ‖ `chunkIndex` u64 |
| `0x09` | `unknown-transfer` | host → sender | `transferId` (16)                                      |
| `0x0A` | `cancel`           | both          | `transferId` (16) ‖ `reason` u8                        |

A message in the wrong direction, of an unknown type, or arriving when the state machine doesn't expect it is `unexpected-message`.

**manifest.** A batch's manifest can be larger than one frame (up to 1,000 files with 1,024-byte names), so it is sent as one or more consecutive `manifest` messages, called parts:

| Size | Field                                                  |
| ---- | ------------------------------------------------------ |
| 1    | type `0x01`                                            |
| 16   | `transferId`                                           |
| 4    | `fileCount`, u32: files in the whole batch, 1 to 1,000 |
| 4    | `firstIndex`, u32: index of this part's first entry    |
| 2    | `entryCount`, u16: entries in this part, at least 1    |
| …    | `entryCount` entries                                   |

Each entry:

| Size | Field                                                         |
| ---- | ------------------------------------------------------------- |
| 8    | `size`, u64: bytes, at most 2^53 − 1                          |
| 8    | `lastModified`, u64: ms since the Unix epoch; 0 means unknown |
| 2    | `nameLength`, u16: 1 to 1,024                                 |
| …    | `name`: UTF-8, exactly as the sender's file is called         |
| 1    | `typeLength`, u8: 0 to 255                                    |
| …    | `type`: UTF-8 media type, may be empty                        |

The first part has `firstIndex = 0`; each next part continues at `firstIndex + entryCount` of the one before; the last part ends exactly at `fileCount`. Every part repeats the same `transferId` and `fileCount`. While a manifest is incomplete the sender sends nothing else but more parts or `cancel`. A sender fills each part greedily up to the frame limit. Names and types must be valid UTF-8 (invalid is `bad-message`) and are otherwise untrusted: the host's storage layer sanitizes names, never the protocol.

**refuse** `reason`: `1` = storage-full. `available` is the free space in bytes the host knows of, or `0xFFFFFFFFFFFFFFFF` if it doesn't know.

**cancel** `reason`:

| Value | Meaning                                                                  |
| ----- | ------------------------------------------------------------------------ |
| 0     | The person cancelled.                                                    |
| 1     | `storage-full`: the host's storage is full.                              |
| 2     | `permission-lost`: the host lost permission to write.                    |
| 3     | `io`: another storage error.                                             |
| 4     | `protocol`: the sending side detected a violation and is failing closed. |
| 5     | `source-error`: the sender couldn't read a file.                         |

Unknown reasons are treated as `protocol`.

## 10. Batches, flow control and receipts

A **batch** is one manifest's files. On one connection a sender sends batches one after another; a new batch may start once the previous one is done, refused, cancelled or failed.

1. **Manifest.** The sender picks a fresh random `transferId` and sends the manifest parts. Before that it checks the [limits](#13-limits) and refuses to start a batch that breaks them. A transfer id is announced at most once per attachment.
2. **Ready or refuse.** When the host has the whole manifest it validates the limits (`limit-exceeded` otherwise), then asks its storage whether the batch fits (`Sink.check`). It answers `ready`, or `refuse` with the reason. The sender sends no data before `ready`.
3. **Data.** The sender sends the files' chunks in manifest order, file after file, never interleaved.
4. **Writing.** The host writes each verified chunk through `FileWriter.write(offset, plaintext)`, creating the file with `Sink.create` when its first chunk arrives. Only when the write has resolved does it count the chunk as written.
5. **Acks.** The host sends `ack(transferId, fileIndex, chunks)`, where `chunks` is how many of that file's chunks are written (so the next index it expects). Acks are cumulative and coalesced: the host sends one after a write when at least 1 MiB (`ACK_INTERVAL`, 1,048,576 bytes) has been written since its last ack, or when no further frames are waiting to be processed. It never acks a file's last chunk; the file-done receipt covers it.
6. **File-done.** When a file's last chunk is written and `FileWriter.close()` has resolved, the host sends `file-done(transferId, fileIndex)`.
7. **Batch-done.** After the last file's `file-done`, the host sends `batch-done(transferId)`.

**Flow control.** The sender counts as _unacknowledged_ every plaintext byte it has sent and the host hasn't yet acknowledged (by `ack`, `file-done` or `resume-from`). It never lets that exceed **16 MiB** (`WINDOW`, 16,777,216 bytes). It also respects the transport's own backpressure: it pauses while the data channel's `bufferedAmount` is above a high-water mark (1 MiB in the reference implementation) and continues when it drains. Since the host writes before it acks, the host never buffers more than one window of verified data, and the sender never holds more than one window of unacknowledged data, however large the files are.

**The host enforces the window.** It doesn't trust the sender to respect it: once more than **32 MiB** (two windows) of frames are received and not yet processed, it fails closed with `limit-exceeded`. An honest sender can't get there: what waits at the host is at most one window plus 30 bytes of framing per chunk. Resume doesn't change that: frames from a dropped connection are already waiting when the sender's `resume` arrives behind them on the new one, and the sender sends no data on the new connection until `resume-from`, which the host sends only after everything queued before the `resume`. So only a sender that ignores acks reaches the limit, and stopping it keeps a modified sender from growing the host page's memory until it crashes. The limit is local to the host and changes nothing on the wire.

**What the sender checks.** Acks for a file must not go backwards, must not exceed what was sent, and must stay below the file's chunk count. `file-done` must name the next file in order whose chunks were all sent, and `batch-done` must follow the last `file-done`. Anything else is `unexpected-message`.

**Receipts are the only proof of delivery.** The sender shows a file as delivered only on its `file-done` (or a `resume-from` past it, [§11](#11-resume)), and the batch only on `batch-done`. They arrive on the encrypted, authenticated control channel, so neither the server nor the network can forge them.

**Progress.** Both sides expose _confirmed bytes_: for the sender, bytes the host has acknowledged; for the host, bytes written to storage. Speeds and estimates are left to the app.

There are no timers in the protocol. If frames simply stop arriving, nothing completes and no receipt is shown; noticing a dead connection is the transport's and the app's job, after which they resume.

## 11. Resume

When the data channel dies (a Wi-Fi blip, a locked phone) and both pages are still open:

1. The app runs a **new handshake** and opens a new data channel. Control counters start again at 0 under the new keys.
2. If the sender's current batch got `ready`, the sender's first control message is `resume(transferId)`. If it hadn't got `ready` yet, it simply sends the manifest again, with the same `transferId`. If the person cancelled while disconnected, it sends `cancel`.
3. The host answers `resume` with exactly one of:
   - `resume-from(transferId, fileIndex, chunkIndex)`: the batch is incomplete; every file before `fileIndex` is complete (its writer closed), and `chunkIndex` chunks of file `fileIndex` are written, `0 ≤ chunkIndex < n`. The host is authoritative, because it knows what it durably wrote.
   - `batch-done(transferId)`: the batch was already complete.
   - `cancel(transferId, reason)`: the batch was cancelled or failed.
   - `unknown-transfer(transferId)`: the host has no such batch (for example after a reload). The sender treats the batch as failed (`unknown-transfer`); the app may offer to send again.
4. The sender continues from that point with the **new** session's keys, re-sending everything not yet acknowledged. Files before `fileIndex` count as delivered: `resume-from` is an authenticated receipt for them. Re-sent bytes overwrite whatever is there.
5. The host keeps its open `FileWriter` across the gap.

`resume` is valid only as the first control message of an attachment, and the sender accepts only one `resume-from` per `resume`, so an honest sender never encrypts two different chunks under the same key and nonce. A `resume-from` that goes back before a `file-done` or an `ack` the host already sent is `unexpected-message`.

**Frames around the gap.** Frames that arrived before a channel closed are authentic, so each side still handles them until a new attachment begins; from then on, any still waiting from the old channel are discarded, and only the new attachment's `resume` counts. A write that finishes after the gap counts as written, but its `ack` or `file-done` isn't sent on the new channel: the answer to `resume` covers it.

**A new manifest while a batch is incomplete:** the host aborts only the in-progress file (`FileWriter.abort()`); completed files stay, since they were delivered.

## 12. Cancel and errors

**Cancel.** Either side can cancel the current batch with `cancel(transferId, 0)`. The host aborts the in-progress file and keeps the completed ones. After cancelling, the host ignores data frames still in flight for that batch without decrypting them, and the sender ignores everything for it except `ack` and `file-done`, which still update what it shows. The host handles frames in order, so a sender's `cancel` takes effect after the chunks sent before it, at most one window; if those complete the batch first, the files were delivered and the sender's late receipts say so. A host's own cancel takes effect at once.

**Storage errors.** If `Sink.check`, `Sink.create`, `FileWriter.write` or `FileWriter.close` rejects, the host aborts the in-progress file and sends `cancel` with reason 1, 2 or 3 for the `SinkError` code `storage-full`, `permission-lost` or `io` (any other rejection counts as `io`). The batch fails with that code on both sides; the connection stays usable for another batch.

**Source errors.** If the sender can't read a file, it sends `cancel` with reason 5 and the batch fails with `source-error`.

**Protocol violations fail closed.** A bad frame, a failed tag, a wrong counter, an unexpected message, a chunk past the announced size, or a broken limit ends the session: the detecting side sends `cancel` with reason 4 if it can, closes the transport, aborts any in-progress file, and reports a typed error. A failed session can't be resumed. A peer that receives `cancel` with reason 4 fails with `peer-error`.

| Error code                              | Meaning                                                        |
| --------------------------------------- | -------------------------------------------------------------- |
| `bad-message`                           | A Room message or control message that doesn't parse           |
| `bad-frame`                             | A data channel frame with a wrong kind, length or flags        |
| `auth-failed`                           | An AES-GCM tag didn't verify                                   |
| `replayed`                              | A counter that was already used                                |
| `out-of-order`                          | A counter, file index or chunk index ahead of the expected one |
| `unexpected-message`                    | A valid message that the state machine doesn't allow now       |
| `size-exceeded`                         | More data than announced                                       |
| `limit-exceeded`                        | A manifest or message that breaks a limit                      |
| `unsupported-version`                   | Another protocol version                                       |
| `pin-mismatch`                          | The hello's key doesn't match the link's pin                   |
| `confirmation-failed`                   | A key confirmation didn't verify, or decapsulation failed      |
| `stale-handshake`                       | An init for an older hello (not fatal: ignore it)              |
| `unknown-transfer`                      | The host doesn't know the batch being resumed                  |
| `refused`                               | The host's storage said the batch doesn't fit                  |
| `storage-full`, `permission-lost`, `io` | Storage errors, from `SinkError`                               |
| `source-error`                          | The sender couldn't read a file                                |
| `peer-error`                            | The other side failed closed                                   |
| `cancelled`                             | The person cancelled                                           |

## 13. Limits

The host enforces these on everything it receives; the sender checks them before starting a batch.

| Limit                          | Value                  |
| ------------------------------ | ---------------------- |
| Files per batch                | 1 to 1,000             |
| Raw file name                  | 1 to 1,024 UTF-8 bytes |
| Media type                     | 0 to 255 UTF-8 bytes   |
| File size                      | 0 to 2^53 − 1 bytes    |
| Total batch size               | at most 2^53 − 1 bytes |
| Data channel frame             | 65,536 bytes           |
| Data chunk plaintext           | 65,472 bytes           |
| Control message plaintext      | 1 to 65,511 bytes      |
| Room `data` string             | 60,000 characters      |
| Signal payload                 | 44,000 bytes           |
| Handshake extensions           | 1,024 bytes            |
| Unacknowledged bytes in flight | 16 MiB                 |

## 14. Versioning and the verification-code slot

The version appears in three places: the link (`v1`), the HPKE `info` and every label (`JustSend v1 …`), and the first byte of every Room message. A version-2 protocol changes all three, so keys from different versions can never collide, and a v1 implementation rejects anything else as `unsupported-version`.

Within v1, `hello` and `init` each carry a `flags` field and an extensions field for compatible additions. Version 1 implementations send `flags = 0` and no extensions, and ignore flag bits and extensions they don't understand. They are safe to ignore because both are inside the transcript hash: neither the server nor the network can add, remove or change them without failing confirmation.

**Verification code (v0.2).** A link that leaks lets whoever holds it send files. Version 0.2 will let both people compare a short code read out over another channel. The slot is reserved now: hello flag bit 0 (`0x0001`) will mean "the host shows a verification code", the matching init flag bit 0 will mean "the sender shows it too", and the code will be derived from `verificationKey` ([§5](#5-the-key-schedule)), which is already part of every session and of the test vectors. Version 1 doesn't display it.

## 15. Test vectors

[`src/core/vectors/v1.json`](../src/core/vectors/v1.json) fixes, for one set of inputs, every intermediate value of this protocol. All byte strings are lowercase hex unless the field name ends in `B64` or is a link or room id.

| Field                                     | What                                                                                                                                                                             |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inputs`                                  | X-Wing seed (the host's private key), link secret, origin, host nonce, the 64-byte X-Wing encapsulation randomness (`eseed`), transfer id, the test file's size and content rule |
| `publicKey`                               | the host's X-Wing public key                                                                                                                                                     |
| `pin`, `roomId`, `link`                   | [§3](#3-the-link-and-the-room-id)                                                                                                                                                |
| `hpkeInfo`, `exporterContext`, `exported` | [§4.3](#43-what-each-side-does)                                                                                                                                                  |
| `helloB64`, `initB64`, `acceptB64`        | the Room messages, as the base64url `data` strings                                                                                                                               |
| `enc`, `transcriptHash`, `session`        | [§5](#5-the-key-schedule)                                                                                                                                                        |
| `keys`                                    | every derived key, by name                                                                                                                                                       |
| `signal`                                  | one sealed signal: payload, counter, direction, and the resulting `dataB64` string                                                                                               |
| `manifest`                                | the plaintext of a manifest of two files (the test file, then an empty one) and the sealed control frame carrying it (counter 0, sender → host)                                  |
| `file`                                    | the file key; the first chunk's frame (its length, first 64 bytes, last 16 bytes and SHA-256) and the full last-chunk frame                                                      |
| `emptyFile`                               | the file key of file index 1 and the single frame of an empty file                                                                                                               |

The test file's content is byte `i mod 251` at offset `i`, and its size is `CHUNK + 100`, so it has one full chunk and a short last one. `src/core/vectors.test.ts` regenerates every value and compares; the derivations were also checked independently of the reference code, from this document alone.

The implementation is also checked against the published vectors of its building blocks: X-Wing (`draft-connolly-cfrg-xwing-kem-11`, Appendix C), HPKE with X-Wing (`draft-ietf-hpke-pq-05`, Appendix A.5: key schedule and exports), and RFC 9180's export-only suite (Appendix A.7). They are in `src/core/vectors/` too.

## 16. Threat model

What JustSend v1 is meant to guarantee, and, as plainly, what it isn't.

### The parties

- **The host and the sender** run the JustSend page in their browsers. Each trusts its own device and browser.
- **The server** (the Cloudflare Worker and its Rooms) is untrusted for confidentiality and integrity: it relays, but it may read, drop, delay, reorder, replay or forge anything it relays.
- **The network** between everyone is untrusted.
- **The link** is the only credential. Whoever holds it can act as the sender.

### What it protects

- **Contents, names, sizes and types of files** are visible only to the two browsers. The server never sees them, nor does the network: they travel encrypted by AES-256-GCM under keys from the post-quantum handshake, _inside_ WebRTC's own DTLS encryption.
- **Post-quantum confidentiality.** The keys come from X-Wing, which stays secure as long as either ML-KEM-768 or X25519 does. A recording of today's traffic can't be decrypted later by a quantum computer that breaks X25519 (and with it DTLS's classical key exchange), unless it also breaks ML-KEM.
- **The server can't get in the middle.** The pin in the link authenticates the host's key to the sender; the link secret authenticates the sender to the host; and the WebRTC setup, including the DTLS fingerprints, is sealed under the session keys, so the server can't substitute its own.
- **Only link holders learn the host's IP address.** ICE candidates are sealed, so the server and anyone without the link never see them.
- **Integrity.** Every chunk is authenticated in order, with its file's end, so storage only ever receives exactly the bytes the sender sent; anything else fails closed. Replayed handshakes, signals and frames are rejected.
- **Delivery receipts can't be forged.** The sender shows "Delivered" only on authenticated receipts written by the host's browser after the file is closed in storage.
- **Fresh keys every time.** Each handshake produces new keys from a fresh nonce and a fresh encapsulation, and each file has its own key.

### What it does not protect against

- **A leaked link.** Anyone who gets the link before the intended sender uses it can send files to the host, and learns the host's IP address while connecting. The link travels through whatever app the host chooses (chat, mail), and that app's servers, backups and link previews see all of it, the secret included. Send links over a channel you trust, and let them expire. The v0.2 verification code will let the host confirm who is sending.
- **A malicious server serving malicious code.** JustSend is a web app: the page and its scripts come from the server each time. Whoever controls the site (or its hosting account) can serve code that leaks keys and files, and no protocol can prevent that. Mitigations are outside the protocol: open source, pages that name the commit they were built from, a strict CSP, and running your own copy.
- **Compromised devices or browsers,** including malicious extensions. They see everything the page sees.
- **Malicious files.** The protocol delivers exactly what the sender chose. It authenticates that a link holder sent the bytes, not that they are safe. Names are sanitized by the storage layer; contents aren't inspected.
- **Metadata visible to the server:** both parties' IP addresses (from their WebSocket connections), when they connect, the room id, the host's public key (relayed in `hello`, and with it the pin, which is its hash and isn't secret), the number, timing and sizes of signaling messages, and whether a direct connection worked. The server never learns the secret, keys, names, sizes or contents.
- **Metadata visible to the network and to STUN servers:** both IP addresses, that a WebRTC connection exists, and roughly how many bytes cross it, which approximates the total size of the files.
- **The two parties learn each other's IP addresses.** That's inherent to a direct connection, and JustSend has no relay to hide them.
- **Availability.** The server or the network can always block, delay or drop the connection, and an exhausted free quota stops JustSend for the day. The protocol fails closed rather than delivering anything wrong, but it can't force delivery.
- **The sender's identity.** The host learns only that the sender has the link.
- **Forward secrecy for the life of a link.** The host's X-Wing key lives as long as its link, in the host's page. Someone who obtains both that private key and the link secret while the link is alive can decrypt handshakes recorded under it, though the DTLS layer underneath still has its own forward-secret (classical) keys. Closing the room ends the key.
- **A host that lies.** A host's browser could send a receipt and then delete the file. Receipts prove the host's JustSend page wrote and closed the file, not what the person does next.
- **Side channels and implementation bugs** in the browser, WebCrypto, or the HPKE and ML-KEM libraries. The JavaScript ML-KEM implementation is not hardened against timing attacks by a local observer.
- **Young, unaudited post-quantum code.** X-Wing comes from `@hpke/hybridkem-x-wing` 0.7.1 and ML-KEM-768 from `mlkem` 2.7.2. Both are recent JavaScript libraries that pass the published test vectors (as JustSend's own vector tests check) but haven't had an independent security audit. Two things limit the damage if one of them is wrong. X-Wing is a hybrid: its shared secret depends on X25519 as well, so a broken ML-KEM implementation leaves confidentiality to X25519, as strong as today's classical key exchange though no longer post-quantum. And the link secret is the salt of the session key derivation ([§5](#5-the-key-schedule)), so someone without the link can't derive the session keys even from a broken encapsulation.
