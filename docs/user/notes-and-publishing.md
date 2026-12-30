# Notes and publishing

A **note** is a Markdown file in your notes folder. You can publish it to eLabFTW as an **experiment** or a **resource**. Until then it is a draft that exists only on your computer.

Shortcuts are written for macOS. On Windows and Linux, use `Ctrl` instead of `⌘`.

## Find a note

The sidebar has three lists:

| List          | Contents                                                                           |
| ------------- | ---------------------------------------------------------------------------------- |
| **My notes**  | Your local notes and your own eLabFTW experiments, in one list                     |
| **All notes** | Every eLabFTW experiment you can see, including your own published ones            |
| **Resources** | eLabFTW resources, such as samples, reagents, and instruments, and resource drafts |

- `⌘K` searches titles, `#ID`s, authors, tags, and text.
- **Sort** and **Filter** sit above the list and also work while you search.
- **New note** (`+`) starts a draft at once.

An entry without a local note opens for reading. If you may edit it, press **Edit** to turn it into a note.

### Table and cards

Press **Widen list** (`⌘⇧\` or `Ctrl+Shift+\`) to spread the list over the whole window. Switch between **Table**, which sorts when you click a heading, and **Cards**. One click previews an entry on the right. A second click or `Enter` opens it. Press `Esc` to go back to the note you were writing.

## Write

Notes save automatically. The editor shows the finished text; choose **More → Edit as Markdown** to work on the source.

| To                              | Do this                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Insert something                | Type `/` for figures, files, tables, equations, steps, headings, lists, and code                                          |
| Link a note or a resource       | Type `@` and part of its name                                                                                             |
| Resize a table                  | Click the bar below or beside it to add a row or column, or drag it to add several. Dragging back removes only blank ones |
| Change a row or column          | Open its `⋯` menu                                                                                                         |
| Change a caption or width       | Click the figure                                                                                                          |
| Swap a figure                   | Click it and choose **Replace image**, or drop an image on its middle. Caption, width, and position stay                  |
| Read a linked note beside yours | Click the link. It opens on the right                                                                                     |

**Links** and **Linked from** below the text show what the note refers to and what refers to it.

### Properties

Click the line under the title to set the date, category, status, tags, and visibility. elabox stores them as YAML at the top of the file, so you can also edit them there. Every field is optional:

```yaml
title: Solvent screening
date: 2026-12-27
category: Synthesis
status: Running
tags: [screening]
links: [items/12]
read: team
write: owner
attachments: [assets/run.csv, research:screening/run.csv] # sent along without appearing in the text
id: 34 # the eLabFTW entry this note belongs to
entity: items # only for a resource
```

### History

Choose **More → History** to compare earlier versions of the text with the current one. The list combines:

- **Local**: versions you saved in elabox
- **Outside**: versions written by another program
- **Published**: versions you approved
- eLabFTW's own revisions, for reading and copying only

**Restore this version** brings back the text but not the properties. You can undo it.

### Edits by other programs

You can edit a note in any editor while it is open in elabox. If you have no unsaved changes, elabox reloads the file, marks what changed, and offers **Undo**.

If both sides changed, autosave pauses. **Show changes** compares them. Then choose **Load the outside version** or **Overwrite with this version**.

### Drafts and offline copies

The **More** menu can also duplicate a note, switch a draft between experiment and resource, and delete a draft that was never sent. Deleting a draft leaves its figures on disk.

**Save linked entries for offline use** keeps read-only copies of the experiments and resources a note links to.

## Publish

Press **Publish to eLabFTW**. The sheet shows where the note goes and what will change: text, properties, figures, attachments, and steps. Nothing is sent until you press **Publish**, and exactly what you reviewed is sent. If the note changes in the meantime, press **Check again**.

Sending continues if you close the sheet. If the connection drops, elabox checks what arrived instead of blindly sending it twice. When it cannot tell, it stops and asks you.

Some actions are not part of a note's text and take effect in eLabFTW at once: posting a comment, changing a booking, and checking off a step that is already published.

### When the entry also changed in eLabFTW

elabox compares three versions: yours, the current one in eLabFTW, and the last one both had in common. If both sides changed, it shows **This entry was also edited on the Web** and asks which version should continue:

- **Load the latest from the Web** replaces the text of your note.
- **Update with this note** overwrites the changes in eLabFTW.
- **Show the Web version beside** opens it for comparison first.

An entry that is locked in eLabFTW cannot be published to until it is unlocked there.

### Visibility

Set **Who can view** and **Who can edit** before you publish. If you set neither, eLabFTW uses your team's default.

| In the app   | In the file   |
| ------------ | ------------- |
| Only me      | `owner`       |
| Admins and I | `owner+admin` |
| Team         | `team`        |
| All users    | `account`     |
| Anyone       | `public`      |

The app offers **Admins and I** only when the note already uses it. Extra teams and users who were given access in eLabFTW keep it.
