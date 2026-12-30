# Install elabox

## Requirements

- macOS (Apple silicon or Intel), Windows (x64), or Linux (x64)
- An account on an **eLabFTW 6.x** server. Earlier versions are not supported.
- An eLabFTW API key with read and write access. Create it in your eLabFTW user settings.

elabox is alpha software. Try it against a non-production eLabFTW instance first, and back up your notes folder.

## Install the desktop app

Download the file for your system from [GitHub Releases](https://github.com/youthesame/elabox/releases). Alpha builds are unsigned, so your system may block the first start.

| System  | File        | Steps                                                                                                 |
| ------- | ----------- | ----------------------------------------------------------------------------------------------------- |
| macOS   | `.dmg`      | Move elabox to Applications, run `xattr -cr /Applications/elabox.app` once in Terminal, then open it. |
| Windows | `.exe`      | Run the installer. If SmartScreen appears, choose **More info → Run anyway**.                         |
| Linux   | `.AppImage` | Make the file executable with `chmod +x`, then run it.                                                |

To run elabox from its source code instead, see the [development runbook](../operations/development.md).

## Set up elabox

On first start, **elabox setup** asks for:

| Field               | What to enter                                                                                               |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| **Notes folder**    | Where your `.md` notes are kept. elabox suggests `elab-notes` in your home folder.                          |
| **Research folder** | Optional. The folder that already holds your figures and data. Notes show these files without copying them. |
| **eLabFTW URL**     | The address of your eLabFTW server.                                                                         |
| **API key**         | The key you created in eLabFTW.                                                                             |

The research folder may contain the notes folder, but it cannot be inside the notes folder.

To change either folder later, open **Settings → eLabFTW and apps → Folders**. A new notes folder takes effect the next time elabox starts.

### Use notes from another computer

If elabox already runs on another computer, leave the other fields as they are and fill in only the last one: an invite code or pairing link from that computer. This computer then shows the notes of the other one and keeps no notes folder or API key of its own. [Remote access](./remote-access.md) explains how to get a code.

## Language and theme

The interface is available in English and Japanese. It starts in Japanese on a Japanese system and in English on any other.

Open **Settings → Appearance** to change **Language** and **Theme** (**System**, **Dark**, or **Light**). The settings shortcut is `⌘,` on macOS and `Ctrl+,` on Windows and Linux.

## Update the desktop app

elabox checks for a new version shortly after it starts and every 30 minutes. The button at the top right of the sidebar shows the state and always does the next step:

1. **Check for updates** looks for a new version now.
2. **Download** fetches the new version. Nothing is downloaded until you press it.
3. **Restart to update** installs it and restarts elabox. Your open note is saved first.

Unsigned macOS builds cannot replace themselves. There, the last step is **Open v… installer**: the disk image opens, and you quit elabox and replace it in Applications. If macOS then refuses to open the new version, run the `xattr` command again.
