# <img src="./logo.svg" width="36" height="36" alt="" align="absmiddle"> Paper Knife

A lightweight, browser-based viewer for `.eml` files.

https://alvi-khan.github.io/PaperKnife/

## Run locally

On Windows, run `start.bat`. Alternatively, with Node.js 20 or later:

```sh
node tests/serve.mjs
```

Open http://127.0.0.1:8080/.

## Privacy and limitations

- Supports one email at a time, up to 50 MiB.
- After initialization, the reader and its parsing workers use only local resources. No further network requests are made. Browser-level networking is outside this guarantee.
- Email content is sanitized; remote images and active content are blocked. Some formatting may differ from the original.
- Sender identity is not verified, and attachments are not malware-scanned.

## Development

After editing the parser, its dependencies, or the logo/favicon SVGs, regenerate the checked-in offline assets with `node scripts/build-worker.mjs`. The deployed static site needs no build step.

Run automated tests with `node --test tests/*.test.mjs`.

The `tests/` directory also includes sample emails and browser tests (`renderer.html` and `slow-render.html`).

## Credits

- [PostalMime 4.3.0](https://github.com/postalsys/postal-mime) — [license](vendor/postal-mime/LICENSE.txt)
- Jost — [SIL Open Font License](vendor/jost/OFL.txt)
