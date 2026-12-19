<h1 align="center">JustSend</h1>

<p align="center">
  <strong>Ask anyone for files. They arrive straight on your computer.</strong><br>
  End-to-end encrypted, peer-to-peer, and never stored on a server. Free and open source.
</p>

<p align="center">
  <a href="docs/hosting.md">Host it</a> ·
  <a href="docs/decisions.md">Why it works this way</a> ·
  <a href="#contributing">Contribute</a>
</p>

---

JustSend is a web app for receiving files from someone else. You make a link and send it to whoever has the files: a colleague with a large, sensitive archive, a client with their documents, a friend with holiday photos. They open it, choose the files, and the files go straight from their browser to yours over a direct WebRTC connection, encrypted end to end with keys from a post-quantum handshake. Nothing to install and no account for either of you. The server only introduces the two browsers to each other, and never sees the files, their names or their sizes.

## How it works

1. **You press Create link** on the start page and send the link however you like.
2. **They open the link, pick files and press Send.** Nothing connects until they do, so link previews in chat apps don't take the link.
3. **The files arrive.** In Chrome and Edge they're written straight into a new folder inside one you picked. In Firefox and Safari they're kept in the browser's storage, and you press Save to put them in your downloads. Their page says Delivered only once your browser has confirmed every file is written.

If the connection drops, the transfer picks up where it stopped, as long as both pages stay open and it comes back within three minutes. The link stays open for more files until you close it. The site's How it works page and [the protocol](docs/protocol.md) have the details.

## Why it can't cost money

The files never touch Cloudflare, so the only server work is the pages and a few small messages per transfer. JustSend runs on Cloudflare's Workers Free plan, in a dedicated account with no card on file, where going over a daily limit refuses requests until 00:00 UTC instead of billing them. There is no TURN relay, because Cloudflare's TURN needs a card and has no spending cap. The worst a busy day or abuse can do is make JustSend "busy today". [docs/decisions.md](docs/decisions.md#hosting-free-and-unable-to-cost-money) has the numbers.

## Security, in brief

- **End to end.** The keys come from HPKE with X-Wing (ML-KEM-768 + X25519), which stays secure as long as either holds. Files are encrypted with AES-256-GCM, chunk by chunk, and every chunk is checked before it's written. The messages that set up the connection are sealed with keys from the same handshake. WebRTC's own encryption underneath isn't post-quantum, but the files are already encrypted inside it.
- **The server can't get in the middle.** The link carries a fingerprint of the host's key and a secret, after the `#`, which browsers never send to a server. The server sees a room id derived from them, from which the secret can't be worked out. It does relay the host's public key, so the fingerprint isn't secret, and doesn't need to be: it only lets the sender check that key.
- **What you still trust, and what's still visible:**
  - **Whoever operates the site serves the JavaScript.** A modified page could leak keys and files, and no protocol can prevent that. The code is open source and every page names the commit it was built from; running your own copy removes the trust.
  - **A direct connection shows each side's IP address to the other**, and only after the handshake, so only to someone who holds the link.
  - **In production, WebRTC asks Cloudflare's public STUN server for your public address** (`ICE_SERVERS` in [`wrangler.jsonc`](wrangler.jsonc)), so that server sees your IP address.
  - **The signaling server sees metadata:** both IP addresses, when they connect, the room id, the host's public key, and the timing and sizes of the setup messages.
  - **Anyone who gets the link can send you files** while it's open. Share it privately.

The full threat model is in [docs/protocol.md §16](docs/protocol.md#16-threat-model), and how to report a vulnerability in [SECURITY.md](SECURITY.md).

### For sensitive files

- **Use desktop browsers, and keep both pages in the foreground** until the transfer is done. Phones and background tabs can pause or close a page mid-transfer.
- **Receive in a Chromium browser with a folder** (Chrome, Edge), or in one with enough free browser storage for the whole batch.
- **Press Close link when you're done.** It ends the link and its keys, so nobody else can use it.
- **After an interrupted transfer into a folder,** delete any leftover file ending in `.crswap`, and the empty file beside it with the real name. Neither is the complete file.

## Browser support

Any recent browser with WebRTC can send. Where received files go depends on the receiving browser, and is decided by feature detection, not by browser name:

| Receiving browser                                            | Where files go                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------------- |
| Chrome, Edge, Opera (desktop)                                | Straight into a new folder inside a folder you pick            |
| Firefox                                                      | The browser's private storage, then **Save** to your downloads |
| Safari (macOS, iOS)                                          | The browser's private storage, then **Save** to your downloads |
| Brave, and other Chromium browsers without the folder picker | The browser's private storage, then **Save** to your downloads |
| Private windows (Firefox, Safari)                            | Can't receive: the page asks for a normal window               |

A browser that has `showDirectoryPicker` uses a folder. One that doesn't, but can write to the origin private file system from a Worker, uses browser storage. Firefox may ask to allow persistent storage when you press Create link; allowing it gives large files more room.

**Tested so far:** end-to-end transfers with matching checksums between Chromium and Firefox and between Chromium and WebKit, in both directions, using Playwright's builds of those engines on macOS. Two pages of Chromium cover everything else: folders, browser storage, resuming after a dropped connection, giving up and trying again, and every problem screen. Not yet tested: real Safari on macOS and iOS, Android browsers, two networks that aren't the same machine, and the cross-browser cases on Linux.

Files in browser storage stay there while the page is open, saved or not. **Clear** deletes them at once. Once the page is closed or reloaded, files you didn't save can't be saved anymore, and JustSend deletes them the next time you open any of its pages in that browser.

## Limits

- **No relay.** Without one, some pairs of networks can't connect directly: by an industry rule of thumb roughly 10–20% of pairs, not measured for JustSend. Both pages say so plainly. The send page reports the outcome to an anonymous daily counter (`/api/stats`), so it will be measured.
- **One sender at a time.** While one sender's page is connected to a link, anyone else who presses Send is told someone else is sending. That includes the minute after a sender's page couldn't connect: it stays in the room so the recipient's page can say so too.
- **A link shared with two people, and bad timing.** If a sender's page briefly loses its connection to the JustSend server, which its files don't need, and a second person with the same link presses Send just then, the second person gets the link. The first transfer stops, and that page says someone else is sending. Files it had delivered in full stay with you.
- **A link lasts 24 hours.** It ends sooner when the host closes it, or closes or reloads the page: the link's keys live only in that page.
- **Up to 1,000 files per batch,** each name up to 1,024 bytes of UTF-8. The protocol sets no practical size limit: the receiver's free space does. In browser storage, a batch must fit the browser's quota for the site; Firefox allows much more once persistent storage is allowed.

## Run it locally

You need **Node.js 24** and npm. No Cloudflare account required.

```sh
npm ci
npm run dev
```

Open the address Vite prints, `http://localhost:5173` by default. The pages, the Worker and its Durable Objects all run in that one dev server. Press **Create link** in one window, then open the link in a second window, of the same browser or another, to send yourself files. Local development hands the browsers no STUN server, so nothing reaches out to Cloudflare, and two windows on one machine connect over local addresses.

To try the production build the way Cloudflare serves it, with its security headers:

```sh
npm run build
npm run preview
```

It serves at `http://localhost:8787`.

## Tests

```sh
npm run validate
npm run test:e2e
```

`npm run validate` runs every check CI runs: types, formatting, the unit tests (in Node, in Chromium, Firefox and WebKit, and in the Workers runtime), the build, and a deploy dry run. The browser unit tests need `npx playwright install chromium firefox webkit` once. `npm run test:e2e` builds the site and runs the end-to-end tests against `npm run preview`, on port 4173, or `E2E_PORT` if set: the `chromium` project, and the `cross-browser` project's transfers between Chromium and Firefox or WebKit, which need those engines installed too. `npm run test:e2e -- --project=chromium` runs only the first.

## Deploy

[docs/hosting.md](docs/hosting.md) walks through deploying your own copy to a free Cloudflare account that can never be charged, and what never to switch on.

## Built small on purpose

Plain TypeScript and hand-written CSS, with no UI framework, built by [Vite](https://vite.dev). The browser does the work: WebCrypto and [HPKE](https://github.com/dajiaji/hpke-js) with the X-Wing post-quantum KEM for the encryption, WebRTC for the transfer, and the File System Access API or the origin private file system for storage. A small Cloudflare Worker with Durable Objects passes the few messages the two browsers need to find each other. The only bundled assets are the [Geist](https://vercel.com/font) fonts, served from the site itself. How it's built is in the [architecture notes](docs/architecture.md).

## Contributing

Pull requests, ideas and bug reports are all welcome.

- Run `npm run validate` before opening a pull request. CI runs the same checks, plus the end-to-end tests, and never deploys.
- Text goes into the page with `textContent`, never as HTML: the CSP enforces Trusted Types, and a test fails on HTML sinks. Module Workers start through `startWorker` in `src/workers/`, the only code allowed to make a script address.
- A change to the wire protocol changes [docs/protocol.md](docs/protocol.md) and its test vectors with it. A change to signaling changes `worker/`, `src/net/` and [docs/signaling.md](docs/signaling.md) together.
- Bundling a new asset or library? Check that its license allows it, and add it to [`public/third-party-notices.txt`](public/third-party-notices.txt).

The reasons behind the design are in the [decisions](docs/decisions.md). Security issues go to the address in [SECURITY.md](SECURITY.md), not to public issues.

## Made by Commit

[Commit](https://github.com/Commit-HQ) is a small team building free, open-source apps for the everyday problems regular people face. JustSend started with a colleague who had a lot of sensitive data to hand over, and no service we were willing to put it through. Write to us at [commit-devs@proton.me](mailto:commit-devs@proton.me).

## License

[GNU AGPL v3.0](LICENSE). The bundled Geist fonts and the HPKE libraries keep their own licenses, listed in [`public/third-party-notices.txt`](public/third-party-notices.txt), which the site serves at `/third-party-notices.txt`.
