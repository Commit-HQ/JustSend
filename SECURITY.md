# Security

JustSend exists to move sensitive files safely, so we take reports seriously.

## Reporting a vulnerability

Please write to [commit-devs@proton.me](mailto:commit-devs@proton.me) and don't open a public issue. Describe what you found and how to reproduce it; we'll confirm we received it, keep you updated, and credit you in the release notes if you'd like.

## Scope

In scope:

- **The app:** the pages and their code in `src/`, including how they store, save and delete received files, and the security headers in `public/_headers`.
- **The protocol:** the link, the handshake, the key schedule, sealed signaling, framing, receipts and resume, as [docs/protocol.md](docs/protocol.md) defines them and `src/core/` implements them.
- **The signaling Worker:** `worker/`, its Rooms and its counters, as [docs/signaling.md](docs/signaling.md) defines them.

Out of scope:

- **A compromised device or browser,** including malicious extensions. They see everything the page sees.
- **The site's operator serving modified JavaScript.** JustSend is a web app, so whoever controls the site or its hosting account can serve code that leaks keys and files. Open source, a strict CSP and running your own copy are the mitigations; no protocol can prevent it.

## The threat model, in short

The full threat model is [docs/protocol.md §16](docs/protocol.md#16-threat-model).

- **The server is untrusted.** It may read, drop, delay, replay or forge anything it relays. It still can't read the files, their names or sizes, or the sealed connection setup, and it can't put itself in the middle: the pin in the link authenticates the host's key, the link secret authenticates the sender, and the WebRTC setup is sealed under keys from the handshake.
- **Post-quantum keys.** The keys come from X-Wing (ML-KEM-768 + X25519), and the files are encrypted with AES-256-GCM inside WebRTC's own encryption, whose key exchange is classical.
- **Young post-quantum libraries.** X-Wing and ML-KEM come from `@hpke/hybridkem-x-wing` 0.7.1 and `mlkem` 2.7.2, which pass the published test vectors but haven't been independently audited. If the ML-KEM implementation were broken, X25519 inside X-Wing would still protect confidentiality, and the link secret is mixed into the key derivation. Reports about either library's use here are in scope.
- **Fail closed.** Every chunk is authenticated in order, with its file's end. A tampered, reordered or truncated transfer stops, and nothing unverified is written. "Delivered" appears only on an authenticated receipt, sent after the file is closed in storage.
- **The link is the only credential.** Anyone who gets it can send files to the host while it's open, and learns the host's IP address while connecting.
- **Not protected:** the metadata the server sees (both IP addresses, timing, the room id and the sizes of signaling messages), what the network and the STUN server see, each side's IP address seen by the other, availability, and forward secrecy within one link's life.

## Supported versions

Only the latest version, the one deployed from `main`, receives fixes.
