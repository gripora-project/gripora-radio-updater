# Standalone development builds

The Python desktop updater installs builds of branches, of open pull requests and of the default branch's last 20 commits. Published Release, RC and Snapshot downloads continue to use GitHub's published SHA-256. The Web application remains release-only.

## Selection and provenance

Open **Master / Branches**, choose one of the two reviewed Gripora repositories, select a branch, an open pull request or a recent commit and, where applicable, a locale. The default branch is identified in the official GitHub listing. The complete 40-character commit SHA is resolved and displayed before the source is downloaded from GitHub codeload. A moved branch does not change the selected commit. There is no fallback to cached older commits, and no Git or additional interpreter is required.

The updater treats the exact commit archive as data, reads only reviewed source layouts and builds a deterministic ZIP without executing code from the downloaded repository. It independently verifies the ZIP with the same package path and staged transaction installer used by released packages. The ZIP's SHA-256 is source-derived, not the digest of a publisher-provided release asset. Every development package contains `gripora-build.json` with the repository, branch, exact commit, version, locale and builder identity.

A pull request's head commit is fetched through the official repository, which serves every pull request head, also one from a fork; such a pull request is marked as not reviewed in the list, and the confirmation says so before anything is built.

## Packaging per repository

- **Lua Scripts:** copy the source card layout (`src/SCRIPTS`, `src/WIDGETS`), retain settings, and stamp the version field `luaVersion` in `SCRIPTS/GR/gr.lua`. The source branch's Lua is preserved without release minification.
- **Ethos Suite:** `src/grsuite` trees resolve locale JSON, select or fall back to the English audio pack, stamp the runtime version/build-info and generate an installer-compatible manifest. The Ethos translator retains unresolved markers; the UI then shows a warning and requires explicit confirmation before installing or exporting such a package.

The existing `GRUPDATE/transaction.json` stores development provenance with the local ZIP digest. A staging interruption can rebuild the original exact commit with the same builder, or accept the original exported ZIP; the digest must match before any further application. Applying-phase recovery keeps using staged files.

## Verification

The builders were carried over from the Rotorflight Radio Updater and adapted to the Gripora layouts. Source and package formats not recognised by the reviewed policy fail before card writes. Native device acceptance on real radios and cards remains a release prerequisite.
