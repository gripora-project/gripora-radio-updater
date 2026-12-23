# Gripora Radio Updater

Installs and updates the Gripora software on a radio's SD card:

- Gripora Suite for Ethos
- Gripora Lua Scripts for EdgeTX (offered once [gripora-lua-edgetx](https://github.com/gripora-project/gripora-lua-edgetx) publishes a release)

## Web page

Open https://radio-updater.gripora.org/, connect the radio in USB storage mode, choose its card and install.

Writing to the card needs a Chromium-based browser such as Chrome, Edge or Opera. In other browsers the page checks a release and downloads the ZIP to unpack by hand.

## Desktop app

Download the archive for your computer from the [releases](https://github.com/gripora-project/gripora-radio-updater/releases), unzip it and start the app.

| System | Notes |
|---|---|
| Windows (x64) | |
| macOS (Apple silicon and Intel) | The app is not signed yet. Allow it the first time under System Settings > Privacy & Security > Open Anyway. |
| Linux (x64) | Needs glibc 2.35 or newer. Switching an Ethos radio to storage mode needs access to its USB HID device (0483:5750), usually through a udev rule. |

The desktop app finds the radio's card by itself. It can also install a branch, an open pull request or a recent commit: see [Master / Branches](docs/development-builds.md).

## Good to know

- Models, preferences and logs stay as they are. The folders of a package are replaced as a whole; the Lua Scripts' `SCRIPTS/GR/settings.lua` is kept.
- Every release download is checked against its published SHA-256 before anything is written to the card. A development build is packed on your computer from the downloaded source, which has no published checksum.
- An interrupted installation can be resumed: connect the card again and choose **Resume installation**. If the updater asks for the original ZIP, choose **Resume using original ZIP**.
- The newest version in the installed language is preselected, and each package says whether an update is available. Release candidates and snapshots are listed after ticking **Include test versions**; they are preselected only where no release is offered, or where the card already holds something newer than the releases offered.
- A ZIP you already have can be installed on the **Local ZIP** tab.

## Development

- [Contributing](CONTRIBUTING.md): how changes come in, versions and releases
- [Development](docs/development.md): run, build and test the web page and the desktop app
- [Architecture](docs/architecture.md): package layouts, the installation steps and recovery

Based on the [Rotorflight Radio Updater](https://github.com/rotorflight/radio-updater). Upstream is kept as the `upstream` remote so its fixes can be merged in.

## License

GPL-3.0, see [LICENSE](LICENSE).
