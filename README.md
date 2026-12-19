<p align="center">
  <img src="public/favicon.svg" width="96" alt="">
</p>

<h1 align="center">JustSend 📡</h1>

<p align="center">
  <strong>Ask anyone for files. They arrive straight on your computer.</strong><br>
  A free, open-source way to receive files, end-to-end encrypted and peer-to-peer.
</p>

<p align="center">
  <a href="https://justsend.hlozancic.top">Try it</a> ·
  <a href="docs/hosting.md">Host it</a> ·
  <a href="docs/decisions.md">Why it works this way</a> ·
  <a href="#contributing">Contribute</a>
</p>

---

A colleague has a big, sensitive archive for you. A client has their documents. A friend has the holiday photos. 📁

With JustSend you make a link and send it to them. They open it, pick the files and press Send, and the files travel straight from their browser to yours. Nothing to install, no accounts, and no server in the middle that ever holds the files, their names or their sizes.

## How it works

1. 🔗 **You press Create link** and send the link however you like.
2. 📤 **They open it, pick files and press Send.** Nothing connects before that, so chat apps' link previews can't use it up.
3. 📥 **The files arrive.** Chrome and Edge write them straight into a folder you pick. Firefox and Safari keep them in the browser until you press Save.

Their page says **Delivered** only once your browser has confirmed every file is written. If the connection drops, the transfer picks up where it stopped, as long as both pages stay open.

## What it does

- 🔐 **Post-quantum encryption, end to end.** Keys come from HPKE with X-Wing (ML-KEM-768 + X25519), and every file is encrypted with AES-256-GCM, chunk by chunk.
- 🕳️ **Peer to peer.** Files go over a direct WebRTC connection. The server only introduces the two browsers.
- 🧷 **The server can't get in the middle.** The link carries the key's fingerprint and a secret after the `#`, which browsers never send to a server.
- 💸 **Can't cost money.** It runs on Cloudflare's free plan, in an account with no card, so a busy day means "busy today", never a bill.
- 🗣️ **Honest when something goes wrong.** Every problem is explained in plain words, with what to do next.

## Good to know

- **Some networks can't connect directly.** There is no relay server, so a small share of network pairs can't reach each other. Both pages say so, and a phone hotspot usually helps.
- **One sender at a time**, up to 1,000 files per batch, and as many batches as you like while the link is open.
- **A link lasts 24 hours**, or until you close it or close the page.
- **Anyone with the link can send you files** while it's open, so share it privately.

| Receiving browser                 | Where files go                       |
| --------------------------------- | ------------------------------------ |
| Chrome, Edge, Opera (desktop)     | Straight into a folder you pick      |
| Firefox, Safari, Brave            | The browser's storage, then **Save** |
| Private windows (Firefox, Safari) | Can't receive, the page explains why |

Any recent browser can send.

## Privacy, honestly

The files are encrypted in the sender's browser and decrypted only in yours. That's a strong design, not a magic one:

- **Whoever runs the site serves the code.** A modified page could leak files, and no protocol can stop that. The code is open, every page shows the commit it was built from, and you can run your own copy.
- **The server sees some metadata:** both IP addresses, when you connect, and the sizes of the setup messages. Never the files. Cloudflare's public STUN server, which tells each browser its public address, sees your IP address too.
- **The two browsers see each other's IP address**, but only after the handshake, so only someone with the link.

For sensitive files, use desktop browsers, keep both pages open in front until it's done, and press **Close link** afterwards. The full threat model is in [docs/protocol.md](docs/protocol.md#16-threat-model), and how to report a vulnerability in [SECURITY.md](SECURITY.md).

## Run it locally

You need **Node.js 24** and npm. No Cloudflare account required.

```sh
npm ci
npm run dev
```

Open `http://localhost:5173`, press **Create link**, and open the link in a second window to send yourself files. Tests, the production preview and releases are in [docs/development.md](docs/development.md).

## Built small on purpose

Plain TypeScript and hand-written CSS, built by Vite. The browser does the real work: WebCrypto and [HPKE](https://github.com/dajiaji/hpke-js) for encryption, WebRTC for the transfer, and the File System Access API or the origin private file system for storage. A small Cloudflare Worker with Durable Objects passes the few messages the browsers need to find each other.

No UI framework, no analytics, no accounts. How it fits together is in the [architecture notes](docs/architecture.md).

## Host your own

[docs/hosting.md](docs/hosting.md) walks through deploying a copy to a free Cloudflare account that can never be charged, and what never to switch on.

## Contributing

Pull requests, ideas and bug reports are all welcome. 💙

- Run `npm run validate` before opening a pull request. CI runs the same checks, plus end-to-end tests, and never deploys.
- Text goes into the page with `textContent`, never as HTML. The CSP enforces Trusted Types, and a test fails on HTML sinks.
- A change to the wire protocol updates [docs/protocol.md](docs/protocol.md) and its test vectors. A change to signaling updates [docs/signaling.md](docs/signaling.md).
- Bundling a new asset or library? Add its license to [`public/third-party-notices.txt`](public/third-party-notices.txt).

More conventions are in [docs/development.md](docs/development.md). Security issues go to the address in [SECURITY.md](SECURITY.md), not to public issues.

## Made by Commit

[Commit](https://github.com/Commit-HQ) is a small team building free, open-source apps for the everyday problems regular people face. JustSend started with a colleague who had a lot of sensitive data to hand over, and no service we were willing to put it through. Write to us at [commit-devs@proton.me](mailto:commit-devs@proton.me).

## License

[GNU AGPL v3.0](LICENSE). The bundled Geist fonts and HPKE libraries keep their own licenses, listed in [`public/third-party-notices.txt`](public/third-party-notices.txt).
