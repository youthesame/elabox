# elabox

Local-first desktop and web workspace for **eLabFTW 6.x**.

Write Markdown notes on your own disk, preview plots and documents straight from your research folder, and book shared equipment. Connect your own AI agents over a local socket. Changes to your notes reach eLabFTW experiments and resources only after you have reviewed the diff.

The interface is available in English and Japanese.

> [!WARNING]
> **elabox is experimental alpha software, provided AS IS, without warranty of any kind.** Expect bugs, breaking changes, and potential sync issues. Nothing is guaranteed.
>
> Try it against a demo or other non-production eLabFTW instance first, and keep backups of your local notes folder.

## Installation

### Desktop app

Download elabox for macOS, Windows, or Linux from [GitHub Releases](https://github.com/youthesame/elabox/releases). Alpha builds are unsigned, so the first start needs one extra step:

- **macOS:** move elabox to Applications, then run `xattr -cr /Applications/elabox.app`.
- **Windows:** in the SmartScreen dialog, choose **More info → Run anyway**.

### From source

Requires [Node.js](https://nodejs.org) ≥ 24 and [pnpm](https://pnpm.io). On Windows, use Git Bash.

```sh
git clone https://github.com/youthesame/elabox.git && cd elabox
pnpm install && pnpm build && pnpm desktop
```

On first start, elabox asks for a notes folder, your eLabFTW URL, and an API key. See [Install elabox](./docs/user/install.md).

## Documentation

Full docs live in [docs/](./docs).

- [Install and first run](./docs/user/install.md)
- [Writing notes and publishing to eLabFTW](./docs/user/notes-and-publishing.md)
- [Research folder, previews, and equipment bookings](./docs/user/files-and-bookings.md)
- [Connecting AI agents and the CLI](./docs/user/agents.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)

## License

[MIT](./LICENSE)
