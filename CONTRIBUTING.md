# Contributing

## How changes come in

- `master` is the development branch. Every change reaches it through a pull request; nobody pushes to `master` directly.
- A pull request says what it changes for the pilot and how it was tested, and names the issue it closes where there is one.
- Code, comments, commit messages and documentation are written in English. Text the pilot reads goes through the translation files in `i18n/` (English `en.json` is the base; the web page and the desktop app share them), never as a literal in the code. A new text adds its key to every language file; a new language adds `i18n/<code>.json` and a line in `i18n/languages.json`. `npm run test:central` fails when a language misses a key or a placeholder.
- The web page and the desktop app behave the same wherever it is technically possible: the same steps, labels and defaults, the same checks and the same messages, and the same activity and debug log. The desktop app may offer more where the browser cannot (Master / Branches, built in the background). Any other difference is named in the pull request, with the reason.
- The checks in `.github/workflows/` must pass before a merge.
- Nothing private goes into the repository: no tokens, no host names or paths of your own machine, no personal data.

## Versions

The updater is numbered `MAJOR.MINOR.PATCH` ([Semantic Versioning](https://semver.org/)):

- **PATCH** -- a fix that changes nothing a pilot has to learn.
- **MINOR** -- something new: a package, a radio, a platform, a step.
- **MAJOR** -- a change that makes an older card layout or an older install unusable without a step by the pilot.

Numbering starts at `0.1.0`. While the updater is below `1.0.0`, a MINOR step may also carry such a change; its release note says so.

- **One place holds the version:** `version` in `package.json`, always plain `X.Y.Z`. The build writes it to `dist/version.json`, from where the web page and the desktop app show it, and `node tools/version.mjs --check` fails when `package-lock.json` or a release tag names a different one.
- **A release is a tag on `master`:** `release/X.Y.Z`, as for the other Gripora updaters. The tag's workflow (`.github/workflows/release.yml`) builds the desktop packages for Windows, macOS and Linux from that commit and publishes them as a GitHub release. The web page keeps being deployed from `master`.
- **A test version (snapshot)** is `snapshot/X.Y.Z`, published as a pre-release and shown as `X.Y.Z-snapshot`; `package.json` says `X.Y.Z`. A tag is never reused, so a second snapshot needs a new version number first.
- **Between releases** the web page is deployed from `master`. It shows the version followed by the commit (for example `0.1.0+3f9a1c2`), so a report always names exactly what was used.

## Release notes (`release-notes/`)

- A pull request that changes what the updater does adds **one file** under `release-notes/`: `release-notes/<short-name>.<feature|fix|build>.md`, holding one list item written as it should read in `Releases.md`. It names no version and no pull request number; both are added when the release is cut.
- A pull request that needs no release note says so in a line of its own in its description: `Release notes: none -- <why>`.
- At release time the notes are collected into `Releases.md` under the new version and the files are removed, in the same commit that sets the version.

## Cutting a release

1. A pull request sets `version` in `package.json` and collects the release notes into `Releases.md`.
2. After it is merged, the commit on `master` is tagged `release/X.Y.Z` (or `snapshot/X.Y.Z`).
3. The release workflow checks the tag against `package.json`, builds and publishes. The release text is the version's section (`## X.Y.Z`) of `Releases.md`; a snapshot cut before the notes are collected takes the fragments under `release-notes/` instead.
