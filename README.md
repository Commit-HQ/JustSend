<h1 align="center">JustSend</h1>

<p align="center">
  <strong>Ask anyone for files. They arrive straight on your computer.</strong><br>
  End-to-end encrypted, peer-to-peer, and never stored anywhere. Free and open source.
</p>

<p align="center">
  <a href="docs/hosting.md">Host it</a> ·
  <a href="docs/decisions.md">Why it works this way</a> ·
  <a href="#contributing">Contribute</a>
</p>

---

> **Work in progress.** JustSend is being built. The sections marked _unfinished_ describe where it's going, not what exists yet.

You open JustSend, press **Create link**, and send the link to whoever has the files: a colleague with a large, sensitive archive, a client with their documents, a friend with holiday photos. They open it, choose the files, and the files stream from their browser into a folder on your computer. Nothing to install and no account for either of you, and no copy of the files anywhere in between.

## What it does

_Unfinished._

- **Receiver first.** The person who wants the files makes the link, so the files go exactly where they asked for them, and nowhere else.
- **Straight from browser to browser.** The files travel over a direct WebRTC connection between the two computers. The server only introduces the two browsers to each other.
- **End-to-end encrypted, with post-quantum keys.** The link carries the key material; everything the server forwards is either public or encrypted. The protocol and its threat model will be in [docs/protocol.md](docs/protocol.md).
- **Large files.** The files are written to disk as they arrive, not held in memory.
- **Nothing kept.** No accounts, no uploads, no storage, no logs. When the transfer ends, the link ends with it.

## Run it locally

You need **Node.js 24** and npm. No Cloudflare account required.

```sh
npm ci
npm run dev
```

Open the address Vite prints. The pages, the Worker and its Durable Objects all run in that one dev server. To try the production build the way Cloudflare serves it, with its security headers:

```sh
npm run build
npm run preview
```

`npm run validate` runs every check that CI runs, and `npm run test:e2e` runs the browser tests.

## Built small on purpose

Plain TypeScript and hand-written CSS, with no UI framework, built by [Vite](https://vite.dev). The browser does the work: WebCrypto and [HPKE](https://github.com/dajiaji/hpke-js) with the X-Wing post-quantum KEM for the encryption, WebRTC for the transfer, and the File System Access API for writing into a folder. A small Cloudflare Worker with Durable Objects passes the few messages the two browsers need to find each other. The only bundled assets are the [Geist](https://vercel.com/font) fonts, served from the site itself.

## Host it

_Unfinished._ JustSend runs on Cloudflare's free plan, and is built so it can never cost money: the files never pass through Cloudflare, and the free plan refuses requests past its limits instead of billing them. [docs/hosting.md](docs/hosting.md) will walk through deploying your own copy, and [docs/decisions.md](docs/decisions.md) explains why it's safe to.

## Privacy, honestly

_Unfinished._ JustSend has no accounts, cookies, analytics or storage. The server sees that two browsers met in a room and how many messages they passed, never who they are, what the files are called, how big they are, or what's in them. It keeps one anonymous number a day: how many pairs of browsers could and couldn't connect directly. The site's privacy page will say the same, and describe the code as it is.

## Contributing

Pull requests, ideas and bug reports are all welcome.

- Run `npm run validate` before opening a pull request. CI runs the same checks, plus the browser tests, and never deploys.
- Text goes into the page with `textContent`, never as HTML: the CSP enforces Trusted Types, and a test fails on HTML sinks. Module Workers start through `startWorker` in `src/workers/`, the only code allowed to make a script address.
- Bundling a new asset or library? Add its license to the third-party notices.

How it's built is in the [architecture notes](docs/architecture.md), and the reasons behind it in the [decisions](docs/decisions.md). Security issues go to the address in [SECURITY.md](SECURITY.md), not to public issues.

## Made by Commit

[Commit](https://github.com/Commit-HQ) is a small team building free, open-source apps for the everyday problems regular people face. JustSend started with a colleague who had a lot of sensitive data to hand over, and no service we were willing to put it through. Write to us at [commit-devs@proton.me](mailto:commit-devs@proton.me).

## License

[GNU AGPL v3.0](LICENSE). Bundled fonts and libraries keep their own licenses.
