# Release

## Package layout

`apps/desktop/electron-builder.json` defines the package.

| Part                             | Where                         | Why                                                                |
| -------------------------------- | ----------------------------- | ------------------------------------------------------------------ |
| `main.mjs`, preload script       | App archive                   | Bundled, including the server                                      |
| Office worker, `@betteroffice/*` | `Resources/app.asar.unpacked` | Native code reads the fonts itself and cannot see into the archive |
| CLI bundle `bin.mjs`             | `Resources/app.asar.unpacked` | Runs in the app's own Electron, so users need no Node.js           |
| `elabox`, `elabox.cmd`           | `Resources/bin`               | Launchers that users link into their `PATH`                        |
| Interface                        | `Resources/web/dist`          | Served locally and uploaded to the relay                           |
| Relay Worker                     | `Resources/relay`             | Deployed to the user's Cloudflare account                          |

On Windows and Linux the folder is called `resources`.

Targets are `.dmg` and `.zip` for macOS (arm64 and x64), an NSIS `.exe` for Windows (x64), and an `.AppImage` for Linux (x64).

## Test a package locally

```sh
pnpm build
pnpm --filter @elabox/desktop pack:dir   # unpacked app, in apps/desktop/release
pnpm --filter @elabox/desktop dist       # installers for this computer
```

Copy the unpacked app out of the repository before testing it. Inside, it could find files that it failed to bring along. On an Apple silicon Mac:

```sh
dir=$(mktemp -d)
cp -R apps/desktop/release/mac-arm64/elabox.app "$dir"
ELABOX_APP="$dir/elabox.app/Contents/MacOS/elabox" pnpm vitest run apps/desktop
```

## macOS signing

| Build          | Signature            | Updates                                                                |
| -------------- | -------------------- | ---------------------------------------------------------------------- |
| No certificate | Ad hoc               | `DiskImageUpdater` downloads the `.dmg`, and the user replaces the app |
| Developer ID   | Signed and notarized | `Squirrel.Mac` replaces the app in place                               |

An ad hoc signature is still required. Without any valid signature, Apple silicon calls a downloaded app damaged.

To sign and notarize, set the repository secrets `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID`.

## Updates

`updater.ts` is one state machine in the main process; the page only draws its state. It uses `electron-updater` to read the manifest of the newest GitHub release, 15 seconds after start and every 30 minutes. Only a pre-release build is offered pre-releases.

- Downloads are checked against the SHA-512 in the manifest, including those of `DiskImageUpdater`.
- Installing happens only when the user asks, never at an ordinary quit. The open note is saved and the server closed before the installer starts. If the installer does not start, the app quits all the same.
- A background check never opens the proxy's password dialog.
- `--update-feed=URL` reads a folder of release files instead of GitHub, over HTTPS or loopback only. The tests use it. An unpackaged app also accepts `ELABOX_UPDATE_FEED`.

## Publish a release

1. Set the same new version in `package.json`, `apps/desktop/package.json`, and `apps/server/package.json`, and merge it to `main`.
2. Start the workflow on `main`: **Actions → Release → Run workflow**, or `gh workflow run release.yml --ref main`.
3. When it has finished, install the release on at least one computer and check that an older version offers the update.

The workflow (`.github/workflows/release.yml`) then:

1. runs `pnpm check:static` and `pnpm test`,
2. creates a draft release named after the version in `apps/desktop/package.json`,
3. builds the app on macOS, Windows, and Linux, tests each packaged app outside the repository, and uploads the files to the draft,
4. publishes the draft as a pre-release once all three platforms are done.

Users never see a half-finished release. If a run fails, fix the cause and run it again: the unfinished draft is replaced. A version that is already published is refused, so raise the version first.

> [!CAUTION]
> Never push a `v*` tag by hand. Publishing the draft creates the tag. GitHub lists a bare tag above the releases, and installed apps would look there for files that do not exist.
