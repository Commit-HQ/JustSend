# Development

How to run JustSend locally, test it and release it. Why it's built the way it is lives in [decisions.md](decisions.md), and how it fits together in [architecture.md](architecture.md).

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

`npm run validate` runs every check CI runs: types, formatting, the unit tests (in Node, in Chromium, Firefox and WebKit, and in the Workers runtime), the build, and a deploy dry run. The browser unit tests need `npx playwright install chromium firefox webkit` once.

`npm run test:e2e` builds the site and runs the end-to-end tests against `npm run preview`, on port 4173, or `E2E_PORT` if set: the `chromium` project, and the `cross-browser` project's transfers between Chromium and Firefox or WebKit, which need those engines installed too. `npm run test:e2e -- --project=chromium` runs only the first.

### What has been tested

End-to-end transfers with matching checksums between Chromium and Firefox and between Chromium and WebKit, in both directions, using Playwright's builds of those engines on macOS. Two pages of Chromium cover everything else: folders, browser storage, resuming after a dropped connection, giving up and trying again, and every problem screen.

Not yet tested: real Safari on macOS and iOS, Android browsers, two networks that aren't the same machine, the cross-browser cases on Linux, and a deploy during a live transfer.

## Browsers

Where received files go is decided by feature detection, not by browser name. A browser that has `showDirectoryPicker` writes into a new folder inside one the user picks. One that doesn't, but can write to the origin private file system from a Worker, keeps files in browser storage until they're saved. Firefox may ask to allow persistent storage when the host presses Create link; allowing it gives large files more room. Private windows in Firefox and Safari can't keep files, and the page asks for a normal window.

Files in browser storage stay there while the page is open, saved or not. **Clear** deletes them at once. Once the page is closed or reloaded, files that weren't saved can't be saved anymore, and JustSend deletes them the next time any of its pages opens in that browser.

## Limits

- **No relay.** By an industry rule of thumb roughly 10–20% of network pairs can't connect directly; that isn't measured for JustSend yet. The send page reports the outcome to an anonymous daily counter (`/api/stats`), so it will be ([decisions.md](decisions.md#no-turn-relay-in-v01)).
- **One sender at a time.** While one sender's page is connected to a link, anyone else who presses Send is told someone else is sending. That includes the minute after a sender's page couldn't connect: it stays in the room so the host's page can say so too.
- **A link shared with two people, and bad timing.** If a sender's page briefly loses its connection to the signaling server and a second person with the same link presses Send just then, the second person gets the link. The first transfer stops, and files it delivered in full stay with the host.
- **A link lasts 24 hours.** It ends sooner when the host closes it, or closes or reloads the page: the link's keys live only in that page.
- **Up to 1,000 files per batch,** each name up to 1,024 bytes of UTF-8. The protocol sets no practical size limit: the receiver's free space does.

## Conventions

- Text goes into the page with `textContent`, never as HTML: the CSP enforces Trusted Types, and `src/no-html-sinks.test.ts` fails on HTML sinks.
- Module Workers start through `startWorker` in `src/workers/`, the only code allowed to make a script address.
- A change to the wire protocol changes [protocol.md](protocol.md) and its test vectors with it. A change to signaling changes `worker/`, `src/net/` and [signaling.md](signaling.md) together.
- A bundled asset or library needs a license that allows it, listed in [`public/third-party-notices.txt`](../public/third-party-notices.txt).

## Releasing

Features collect on `main` and go out together as a version: `0.1.1` for fixes, `0.2.0` for new features. Every page's footer shows the version and the commit it was built from.

1. Add the version's entry at the top of `CHANGELOG.md`, `## 0.2.0 (date)` and a few plain lines about what's new, and commit it.
2. `npm version minor` (or `patch`, `major`) raises the version in `package.json`, commits it, and tags the commit `v0.2.0`. It stops before committing when the changelog has no entry for the new version; put `package.json` and `package-lock.json` back (`git checkout package.json package-lock.json`) and start again from step 1.
3. `git push --follow-tags`, then `npm run deploy` ([hosting.md](hosting.md#deploy)). The pushed tag gets its GitHub release, with the version's changelog entry as its notes (`.github/workflows/release.yml`).
