# Development

## Web page

Requires Node.js 24 and npm.

```
npm ci
npm run build
npm run catalog:sync
npm run serve:updater
```

Open http://localhost:8125/ in a Chromium-based browser. The browser treats `http://localhost` as a secure page and allows access to the card. From another device the page needs HTTPS, which the local server does not offer.

`npm run catalog:sync -- --locale=en` limits the catalogue to English and language-independent files.

## Desktop app

Requires Python 3.14 with Tkinter. The catalogue is generated with Node.js; the Python packages go into their own environment:

```
npm ci
npm run build
npm run catalog:metadata
python -m venv .venv
# Activate the environment for this shell.
python -m pip install -r standalone/requirements-build.txt
npm run desktop
npm run package:desktop
```

`npm run package:desktop` writes a portable archive and its SHA-256 file to `artifacts/`.

- `npm run package:desktop -- --self-test` then starts the packaged app once on a temporary card.
- `npm run package:desktop -- --bundle-packages`, after a full catalogue sync, builds an offline version that contains the packages.
- The app's option `--check-tls` reports whether HTTPS works with the system's certificates.

The archive names carry the version. A snapshot's also name its commit, for example `gripora-updater-0.1.7-snapshot-00e57a7-windows-x64.zip`.

## Tests

```
npm run test:central
npm run test:browser -- chrome
npm run test:desktop
```

The tests run on temporary file systems. The browser tests need a generated catalogue and an installed browser. `test/selection-cases.json` holds the cases that the web page and the desktop app both have to pass for what a package row offers and preselects and for why nothing can be installed; `test/step-cases.json` holds those for the steps of an installation.
