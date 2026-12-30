# AI agents and the CLI

elabox has no built-in AI. You connect an agent you already use, and it works with your notes through the `elabox` command or the MCP server while elabox is open.

## Link the `elabox` command

The command comes with the app. You do not need to install Node.js for it.

**macOS**

```sh
mkdir -p ~/.local/bin
ln -s /Applications/elabox.app/Contents/Resources/bin/elabox ~/.local/bin/elabox
```

**Windows:** add `resources\bin` inside the install folder to your `PATH`. The default is `%LOCALAPPDATA%\Programs\elabox\resources\bin`.

**Linux:** an AppImage is only unpacked while it runs, so extract it once to get a fixed path. Repeat this after an update.

```sh
./elabox-*.AppImage --appimage-extract
mkdir -p ~/.local/bin
ln -s "$PWD/squashfs-root/resources/bin/elabox" ~/.local/bin/elabox
```

**From a source checkout:** after `pnpm build`, link `apps/desktop/bin/elabox`.

On macOS and Linux, `~/.local/bin` must be on your `PATH`. Run `elabox here` to test the link: it prints the note you have open.

## Connect an agent

Install the skill, which teaches an agent how to use the command:

```sh
elabox skills install            # for the agents found in your home folder
elabox skills install --project  # for the current project only
```

You can do the same under **Settings → eLabFTW and apps → External agents** with **Install or update skills**.

For an agent that uses MCP, register this command as a stdio server. **Copy command** in the same place gives you the full version with your notes folder:

```sh
elabox mcp --attach-only
```

## Open a folder in an agent or editor

Press `⌘⇧O` (`Ctrl+Shift+O` on Windows and Linux) to open the research folder the current note refers to. If there are several, or none, elabox asks which folder to open.

Choose the app in **Settings → Appearance → App to open folders**. elabox lists what it finds on your computer: T3 Code, Codex, Antigravity, Claude, Cursor, VS Code, Zed, and your file manager.

## Commands

Note paths are relative to the notes folder. Add `--json` for machine-readable output. `elabox --help` lists every command.

| Command                                                  | What it does                                                    |
| -------------------------------------------------------- | --------------------------------------------------------------- |
| `elabox here`                                            | Show the open note, the selection, and the folders it refers to |
| `elabox status [path]`                                   | List notes, or show the publish status of one                   |
| `elabox read <path>`                                     | Read a note. With `--json`, also its SHA-256                    |
| `elabox new <path> --title T`                            | Create a draft                                                  |
| `elabox save <path> --if-sha <sha> --stdin`              | Replace the text                                                |
| `elabox append <path> --if-sha <sha> --stdin`            | Add text at the end                                             |
| `elabox meta <path> --if-sha <sha> --tags a,b`           | Change properties                                               |
| `elabox steps <path> --add TEXT`                         | Add a draft step                                                |
| `elabox ref <file...>`                                   | Print the Markdown that shows or links a file                   |
| `elabox search <query>`                                  | Search local notes and cached entries                           |
| `elabox view <experiments\|items>/<id>`                  | Read an experiment or resource                                  |
| `elabox attachment <experiments\|items>/<id> <uploadId>` | Get a read-only local copy of an attachment                     |
| `elabox pin <experiments\|items>/<id>`                   | Keep an entry for offline use                                   |
| `elabox review <path> --open`                            | Open **Publish to eLabFTW** in the app for you to decide        |

Commands that change an existing note need the SHA-256 of the version the agent read. If the note has changed since then, the command fails instead of overwriting your work.

## What an agent can do

Through the running app, over the CLI or MCP:

| Allowed                                        | Refused                                                                       |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| Read notes and the eLabFTW entries you can see | Approve or resolve a publish                                                  |
| Create and edit local notes and draft steps    | Delete a note                                                                 |
| Save entries for offline use                   | Change anything in eLabFTW, including comments, bookings, and published steps |
| Open **Publish to eLabFTW** for your review    | Change settings or remote access                                              |

These limits apply to the connection to elabox, not to the agent itself. An agent that can use your files can still edit or delete them directly, and one that has your eLabFTW API key can call eLabFTW without elabox. Do not put the key where an agent can read it: `elabox publish` in standalone mode exists for scripts and approves without the app.

Text and attachments from eLabFTW may be written by other people. Treat them as untrusted input for your agent.
