# Files and bookings

Shortcuts are written for macOS. On Windows and Linux, use `Ctrl` instead of `⌘`.

## The research folder

The research folder is where your figures and data already are. A note refers to a file there as `research:<path>` instead of copying it. When a script writes a plot again, the note shows the new one.

Open **Research folder** (`⌘O`) to browse the folder. Then choose what to do with a file:

- **Insert into the text** shows an image as a figure.
- **Link in the text** adds a link to any other file.
- **Add to attachments** sends the file along when you publish, without showing it in the text.

You can also drag files into a note. Files outside both folders are copied into `assets/` next to the note.

If the drive with your research folder is not connected, references stay in place and work again once it is back.

When new files appear next to a note's figures, a bar offers to insert or attach them.

## Previews

Rest the pointer on a link or file for a short summary. Click to open it on the right, and press **Enlarge** for a view over the whole window.

| Type                       | What you see                                                       |
| -------------------------- | ------------------------------------------------------------------ |
| Images                     | The image                                                          |
| PDF                        | Pages with selectable text                                         |
| Word, PowerPoint           | Pages and slides as they look                                      |
| Excel, CSV, TSV            | Tables. elabox does not calculate formulas; it shows saved results |
| Logs, text, code, Markdown | The text. The summary of a log shows its end                       |
| DOI and arXiv links        | Title, authors, and abstract                                       |
| 3D structures              | An interactive view                                                |

Old Office formats and files with a password have no preview.

### DOI and arXiv lookup

To describe a paper, the computer that holds your notes asks `doi.org`, the registry behind the DOI, or `export.arxiv.org`. The request contains only the identifier and nothing about you.

To stop these requests for this computer and every device connected to it, open **Settings → eLabFTW and apps** and set **Look up DOI and arXiv papers** to **Off**.

### 3D structures

elabox draws structures, trajectories, and volumetric data:

| Kind                   | Formats                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| Structures             | CIF, mCIF, POSCAR, CONTCAR, `.vasp`, XYZ, extended XYZ, `.pdb`, `.pqr`, `.pdbqt`, `.sdf`, `.mol`, `.mol2` |
| Trajectories           | XDATCAR, multi-frame XYZ, `.lammpstrj`, `.gro`, `.arc`                                                    |
| Orbitals and densities | `.cube`, `.cub`                                                                                           |

Drag to rotate. Hold `Shift` to turn within the picture plane, or `⌘` to move. For files with a unit cell, **Cell** shows its outline, **Pack** completes the molecules, **a**, **b**, and **c** look along an axis, and the menu beside each axis repeats the cell. **H** hides or shows hydrogen atoms. A trajectory opens at its last frame.

### Turn a preview into a figure

- **Insert as figure** adds a PDF page, Word page, or slide.
- **Insert this view as a figure** adds a structure exactly as you turned it.

elabox saves the picture in `assets/` and links the original file in the caption. This picture is a copy and does not change with the original.

## Bookings

**Bookings** appears in the sidebar once your eLabFTW has a resource that can be booked. It shows one day of every such resource on a timeline.

- Drag over a free time, or press `+`, then confirm with **Book**.
- Click your own booking to change or delete it.
- Bookings go to eLabFTW immediately. You cannot change them while offline.

### Connect a booking to an experiment

1. Link the instrument in your note, for example with `@`.
2. Set the note's date to the day of the booking.
3. Publish the note. The sheet lists your bookings of that day under **Instrument bookings**. Check the ones to link, and keep the sheet open until sending has finished.

If you closed the sheet too early or linking failed, press **Link** next to the booking in the note. You can also start from the other side: open a booking and choose **Create a note for this booking**.
