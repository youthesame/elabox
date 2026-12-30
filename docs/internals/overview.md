# Overview

elabox targets **eLabFTW 6.x only**. The verified baseline is `6.0.9`: `packages/testkit/src/contract.ts` checks payload shapes against the real server image, and `packages/testkit/src/fake.ts` reproduces the server's traps for the other tests.

Prefer radical simplicity. There are no 5.x compatibility shims, no `content_type: 2` publishing, and no runtime transport fallbacks.

Related: [Publishing and Lean](./publishing-and-lean.md) and [Remote security](./remote-security.md).

## Terms

- **Entity**: an eLabFTW record, `experiments` or `items`. The user docs say experiments and resources.
- **Binding**: the durable link between a local note and its entity.
- **Base**: the last state both sides agreed on, used for the 3-way comparison.
- **Host**: the elabox process that owns a notes folder. A **device** or **client** connects to it.

## Packages

| Package                 | Role                                                                                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `packages/protocol`     | RPC schemas, the TypeScript twins of the Lean kernels, the E2EE handshake, host addresses and invites. Isomorphic, no Node |
| `packages/notemd`       | Frontmatter, Markdown to HTML and back, structure readers. Isomorphic                                                      |
| `apps/server`           | The only owner of SQLite, the API key, and all eLabFTW traffic. Also the CLI and MCP server                                |
| `apps/web`              | The React interface. Never imports server code, Node modules, or credentials                                               |
| `apps/desktop`          | Thin Electron shell: runs the server in process, or acts as a client of another host                                       |
| `packages/relay-worker` | The Cloudflare Worker relay. Runs on workerd alone                                                                         |
| `packages/testkit`      | Fake eLabFTW server and contract suite. Test-only                                                                          |

The import graph is enforced on source text by `test/arch.test.ts`:

```text
protocol ← notemd ← web
protocol ← notemd ← server ← desktop
protocol ← relay-worker
```

Packages never import apps. The desktop app reaches the domain only through `@elabox/server`, and the network only through Chromium.

## Single owner

One process owns a notes folder. `.elabox/owner.lock` guards it, and everyone else talks to the owner over a `0600` Unix socket or a Windows Named Pipe. File system permissions are the authentication there.

| Way in                           | TCP ports                                                     |
| -------------------------------- | ------------------------------------------------------------- |
| Desktop window (`elabox://app/`) | None, or one once the user lets other devices connect         |
| CLI and MCP                      | None                                                          |
| Browser through `elabox serve`   | `127.0.0.1`, behind a token and strict `Host`/`Origin` checks |

### Two databases

- **`state.sqlite` is durable.** It holds bindings, the publish base, the Outbox, pinned blobs, local draft Steps, note history, offline pins, the host's identity, approved devices, connection settings, and unused invites (SHA-256 only). It also keeps the last verified account per `(base_url, sha256(apiKey))`.
- **`index.sqlite` is disposable.** It holds the FTS5 index and cached remote entities. Bumping `PRAGMA user_version` rebuilds the index from the cached entities, and pins re-hydrate a deleted file.

Read-only RPCs must use the lookup-only `binding(path)` and never insert a durable binding row. This covers `notes.list`, `notes.open`, `steps.list`, `attachments.list`, `comments.list`, and `publish.status`.

`remote.refresh` reads every page, up to 50,000 entities. It drops what eLabFTW no longer lists only after the last page has arrived. Pinned entities stay.

Attachment bytes of a finished publish job are dropped from the `blob` table.

### Injected network

All outbound HTTP and WebSocket traffic goes through one `Net` value, injected at startup. The CLI uses `undici` with `EnvHttpProxyAgent`. The desktop app uses Chromium's network stack, which brings the OS proxy, PAC files, and proxy logins, and reconnects when the computer wakes.

## Two roots

| Root           | Scanned and watched | Logical path                   |
| -------------- | ------------------- | ------------------------------ |
| `notesDir`     | Yes                 | Relative to it, such as `a.md` |
| `researchRoot` | No                  | `research:<path>`              |

`researchRoot` may contain `notesDir` but not lie in it. A file inside `notesDir` is never `research:`. Both roots come from `config.json` under `$ELABOX_CONFIG_DIR` or `~/.config/elabox`, unless `--workspace` is given. elabox never searches parent directories for a notes folder.

Every path goes through `resolveIn` in `workspace.ts`. It refuses hidden segments and any way out of the root, both as written and after `realpath`.

### Watching figures

`researchRoot` can be huge or on a network drive, so only the parent directories of `research:` files in recently opened notes are watched.

- A redrawn figure emits `file.changed`, not `notes.changed`.
- A root that is gone is `disconnected`. References, slots, and folder candidates stay.
- `files.fresh` hints at new files at most once a second, on the host only. The RPC of the same name looks through up to three of those folders, never the root itself or a folder of more than 5,000 entries. A remote device with `operate` access polls every 5 seconds while focused.

A note's folders are the top-level folders its `research:` files are in. There is no project metadata.

### References, not copies

A file from either root enters a note as a relative path or `research:<path>`. Only files from outside, and every file dropped on a remote device, are uploaded into `<noteDir>/assets/`. A remote device never sends its own disk paths. Publishing turns each reference into an attachment slot, so `research:` never reaches eLabFTW.

## Notes and entities

A note is bound to its entity by a SQLite row, or by `id:` in its frontmatter, with `entity: items` for resources.

- Read-only RPCs only look an `id:` up. `notes.save`, `notes.setMeta`, and `publish.review` record it, and move the binding when its old file is gone. A note with an `id:` therefore never creates a second entity.
- `notes.checkout` and `notes.pull` write the entity as Markdown and adopt it as the base. Uploads that the body does not show stay on the server. `notes.pull` is a compare-and-swap on `openSha256`.
- An upload maps back to the local path it was published from. Without that record, it maps to a file of the note with the same SHA-256, but only if exactly one matches.
- `read:` and `write:` set the base level and keep the entity's extra teams and users. A raw `permissions:` overrides both.

Frontmatter edits preserve unknown keys and comments, and body edits leave the frontmatter untouched byte for byte. When HTML comes back from eLabFTW, anything Markdown cannot express, such as `rowspan`, stays as a raw HTML block.

### Drafts

Draft operations are for the app and `operate` devices only, never for agents.

- `notes.delete` removes only a note that was never sent, as a compare-and-swap under the save lock. Its binding and local Steps go with it; its figures stay on disk.
- `notes.duplicate` writes an unbound draft without `id:`, and narrows raw `permissions:` to their base levels.
- `notes.setMeta {entity}` changes the type of a draft, never of a published note.

### History

Versions belong to a note's own key, not its file name. The key follows the note into its binding and is deleted with it, so a new note of the same name starts empty.

Every read and write passes `readNote` or `saved`, which record `external` and `local` versions. An approval records `published`. The last version is overwritten while it is under 10 minutes old and of the same kind, unless `history.seal` ended it. elabox keeps 100 versions per note.

eLabFTW's own revisions are listed as HTML to read. They are never written back, neither through `PATCH …/revisions` nor as Markdown.

### Offline

An unreachable eLabFTW starts from the cached verified account. An HTTP 401 or 403 never does. Until `users/me` confirms the same `user@team` live, nothing is written upstream: no Outbox recovery, no approval, no remote Steps.

Pins are read-only snapshots and never serve as a base. Their files live under `.elabox/offline/<scopeKey>/` as `0444` and are checked against their SHA-256 on every read. Viewing an entity live also caches its attachments up to 20 MiB in the background; `remote.changed` announces new ones.

## Reading files

Everything a preview shows is read on the host, within fixed limits:

| What                     | Limit                                      |
| ------------------------ | ------------------------------------------ |
| Folder listing           | One level, 500 entries                     |
| Text preview             | First 64 KiB, as UTF-8 or else Shift_JIS   |
| Thumbnail, image preview | 2 MB, 15 MB                                |
| Attachment               | 100 MB, checked with `stat` before reading |

`asset.peek` and `cards` summarize files and entries from what is already on this computer. An attachment that is neither pinned nor cached is only named, and `asset.get` with `localOnly` refuses to fetch it. The one exception is an image that eLabFTW's listing does not name: `cards` fetches that entity's detail once.

### Office files

A device gets cells for Excel, or one PNG per slide or Word page. It never gets the file or its XML.

- **Bomb guard.** `openZip` adds up what the index claims before unpacking a byte: at most 10,000 entries, 16 MiB of XML, and 64 MiB per entry. It cuts off an entry that turns out larger than it claimed.
- **XML check.** All XML of a file is parsed before the renderer sees it.
- **Isolated rendering.** BetterOffice runs native code in a child process (`officePages.ts` forks `officeWorker.ts`) that has no API key. The process keeps the last three files open, is killed after 15 seconds on one request or 60 idle seconds, and restarts with the next page.
- **No network, no calculation.** Fonts ship with the packages. A formula without a stored result is shown as the formula.

`asset.peek` never starts the renderer.

### Paper lookup

Looking at a note causes requests to third parties in only one case: a DOI or arXiv id. The host then asks `doi.org`, which leads to the registry (Crossref, DataCite, JaLC, or mEDRA), or `export.arxiv.org`.

The hosts are a fixed list, and each redirect is checked against it. A request carries the identifier and nothing about the user. Answers are cached in `index.sqlite` for 30 days, failures for an hour.

A paired device that may read causes such requests too, up to 25 keys per call. `paperLookup: false` stops them for the host and every device: it is read before each request, including queued ones.

## Bookings

eLabFTW cuts a UTC offset off instead of converting it. Times are therefore wall-clock text of the host from end to end (`packages/protocol/src/wall.ts`), never `toISOString()`. `session.info.utcOffset` gives other devices the host's "now".

- A booking list always names the resources in `items[]`. Without them, the user's `scope_events` setting would hide colleagues' bookings and show their time as free.
- A change is sent once. If the answer is lost, the list read again decides, to the minute, because eLabFTW stores midnight as `00:00:01`.
- Which bookings belong to a note is derived, never stored: linked resources × the note's date × the user's own bookings.
- Linking happens after a publish. A failure leaves the publish as it is.
- An experiment the user may not read comes back as `null`, so the app never claims that a booking has none.

## Web client

### One interface, two transports

The same `<App/>` runs everywhere (`rpc.ts`). It calls the server over HTTP on the host, or over a `DeviceSession` (`remote.ts`) under `/s/<url-key>/`, under `/t/`, and in a desktop app connected to another host.

A session tries its routes in turn, direct addresses first and then the relay, until one leads to the host with the pinned key. `useAccess()` only hides what a device may not do; the host enforces it. See [Remote security](./remote-security.md).

`/t/` is plain `http://`, so `crypto.randomUUID` and `navigator.clipboard` do not exist there. `compat.ts` does without them.

### The open note is never unmounted

Saving is a compare-and-swap 600 ms after the last change. Reading another entity covers the open `NoteEditor` or sits beside it, so cursor, undo history, and unsaved text survive. The overview only hides it.

- A clean note whose file changes on disk reloads in place and marks the changed blocks. Undo restores their previous source byte for byte. A dirty note stops in a conflict.
- **Replace image** changes only `src`, as one undo step. The figure's position is followed through every transaction while the upload runs. If it is gone or shows another image by then, nothing is replaced.
- Table handles live outside ProseMirror's DOM. One drag is one transaction. Whether a cell is blank is judged by structure, because a formula has no `textContent`.
- Restoring a version replaces the body as an edit of the open document. Versions are compared as compiled HTML, so notation is not a difference.

### Lists

**My notes** merges local notes with the user's own experiments by entity id. **In progress** at the top has up to 5 own experiments of the last 14 days that are drafts, unsynced, or have open steps. No status name is known to the code.

**Links** joins `links:` with the entities the text names; only the former can be removed there. **Linked from** joins eLabFTW's `related_*_links` with the references of local notes.

### Lookups and viewers

`lookup.ts` shares `cards`, `papers`, and `asset.peek` requests among everything on screen. Server events mark answers as old. An empty answer is asked for again only by a new look, a minute later at the earliest. Changing the transport forgets everything.

3Dmol.js and pdf.js are separate chunks, loaded with the first structure or PDF. The encodings, fonts, and decoders of pdf.js are bundled into one chunk, because the relay takes every file of the build separately and none over 7 MiB.

Rendered HTML from eLabFTW is shown in sandboxed frames. Images over the relay are `data:` URLs in `<img>`, so scripts in an SVG never run.

### Structure files

The readers in `packages/notemd` are shared, so a summary and the viewer agree about a file. 3Dmol.js draws, and also reads formats that carry their own bonds.

- **Bonds** (`bonds.ts`): two atoms are bonded up to 1.18 times the sum of their covalent radii (Cordero 2008), and 3.6 Å at most. A hydrogen has one bond, to the nearest free atom. Ions of groups 1 and 2 have none. More than 500,000 contacts is a read error, not a hanging page.
- **Periodic cells**: images around the cell are considered, so a molecule cut by a face is unwrapped into one piece. An endless network stays in the cell.
- **Disorder**: one alternative is shown. A named `_atom_site_disorder_assembly` is resolved by name; unnamed sites are clustered by distance and take the group with the highest occupancy. A part disordered about a symmetry element (`PART -1`) appears once per place.
- **Unknown species** stay `T1`, `T2`. No element is guessed.
- **Hydrogens** are left out as atoms rather than hidden, so no half bond remains.
- **Projection** is parallel. In that mode the 3Dmol.js camera takes its field of view across, not upwards, and `fit` depends on it.
- **Isosurfaces** start at ±0.02 or ±0.002, or else at a level between the grid's values.
- **Thumbnails** (`StructureThumb`) handle files up to 5 MB, share one WebGL context, exist only near the window, and use `localOnly`.

## Desktop shell

The app is a host with an in-process server, or a client of another host named in `<userData>/config.json`. A client loads only the interface, in its own storage partition, with no App, SQLite, Outbox, or socket. Switching between the two restarts the app.

The preload bridge answers only the main window's own page:

| Bridge                                  | Host | Client |
| --------------------------------------- | ---- | ------ |
| `remote`, `connect`, `update`           | Yes  | Yes    |
| `pathForFile`, `pickFolder`, `discover` | Yes  | No     |
| `computerName`, `find`                  | No   | Yes    |

A connected host therefore never reaches the client's files.

## Agent boundary

elabox is a human-first interface with a CLI, an MCP server, and a skill. It never embeds an agent.

External agents reach the owner over the local socket, where `app.socketCall` enforces `SOCKET_METHODS`:

- **Allowed**: compare-and-swap edits of local notes, local draft Steps, read-only eLabFTW access and pins, the live context (`ui.here`), and opening a review for a human (`ui.openReview`).
- **Refused**: deleting or duplicating a local note, approving or resolving a publish, comments, bookings, toggling a published Step, relay and device administration, configuration, launching apps, and spoofing `ui.report`.

No socket method sends `POST`, `PATCH`, or `DELETE` to eLabFTW. `elabox publish --approve` works only in standalone mode, where the caller supplies the API key itself.

Companion apps start on `notesDir` or a folder of `researchRoot` after unsaved edits are flushed. Their environment has the user's login `PATH` and no `ELAB_*` or `ELECTRON_RUN_AS_NODE` variables.
