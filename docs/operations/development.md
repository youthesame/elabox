# Development

## Prerequisites

- [Node.js](https://nodejs.org) ≥ 24
- [pnpm](https://pnpm.io); the version is pinned by `packageManager` in `package.json`
- [elan](https://github.com/leanprover/elan) for `pnpm check` and `pnpm test`. It installs the Lean version named in `spec/lean/lean-toolchain`.
- Docker, or Apple `container` on macOS, for `pnpm contract` only

On Windows, run the scripts from Git Bash.

## Run from source

```sh
git clone https://github.com/youthesame/elabox.git && cd elabox
pnpm install
pnpm build
pnpm desktop
```

The first start asks for the same [setup](../user/install.md#set-up-elabox) as the installed app. Use a non-production eLabFTW instance.

To work in a browser instead, start the server on its own. It prints a login URL and serves the last built interface:

```sh
ELAB_BASE_URL=https://elab.example.org ELAB_API_KEY=... pnpm dev
```

It uses the notes folder from your `config.json`, and only one process can own a notes folder. Quit the desktop app first, or set `ELABOX_CONFIG_DIR` to a separate directory.

## Scripts

| Command         | What it does                                                                          |
| --------------- | ------------------------------------------------------------------------------------- |
| `pnpm build`    | Build every package. Needed before `pnpm desktop` and after a change to the interface |
| `pnpm desktop`  | Start the desktop app from the build                                                  |
| `pnpm dev`      | Run `elabox serve` from source                                                        |
| `pnpm fmt`      | Format code and docs                                                                  |
| `pnpm check`    | Check formatting, lint, types, and Lean proofs                                        |
| `pnpm test`     | Build the proofs and packages, then run every test                                    |
| `pnpm contract` | Run the contract suite against a real `elabftw/elabimg:6.0.9`                         |

Before you hand over a change, run `pnpm check` and `pnpm test`. CI runs the tests on Linux, macOS, and Windows.

To run one file, build once and call Vitest directly:

```sh
pnpm vitest run test/arch.test.ts
```

## Tests worth knowing

| File                                                         | Guards                                                                                                     |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `test/arch.test.ts`                                          | The import graph, the pinned RPC permissions, the agent allowlist, and the asset limit. Needs `pnpm build` |
| `apps/web/test/i18n.test.ts`                                 | Every Japanese string in the interface has an English counterpart                                          |
| `apps/desktop/test/electron.test.ts`                         | The real Electron app against the fake eLabFTW server. Needs `pnpm build`                                  |
| `apps/server/test/kernel.diff.test.ts`, `relay.diff.test.ts` | The TypeScript kernels agree with Lean                                                                     |
| `packages/testkit/test/contract.*.test.ts`                   | The fake server and real eLabFTW pass the same suite                                                       |

A new RPC method changes the pinned lists in `arch.test.ts`. Decide its access level deliberately; do not just update the list.

On Linux without a display, run the Electron tests under `xvfb-run -a`. Ubuntu may also need `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, because Chromium's sandbox uses user namespaces.

## Contract tests

`pnpm contract` starts a temporary eLabFTW and MySQL on `127.0.0.1`, runs the live suite, and removes both. Images are pinned by digest in `packages/testkit/contract/images.env`.

To support a new eLabFTW version, update the pinned image, run the suite, and fix the client and `fake.ts` together. `ELAB_RECORD=1` records new golden fixtures. Review them before you commit.

## Read next

- [Overview](../internals/overview.md)
- [Release](./release.md)
