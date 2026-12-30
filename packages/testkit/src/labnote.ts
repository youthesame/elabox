/**
 * The Lab Note Acceptance fixture: every Markdown trap the editor and the publish path must survive.
 * Opening, reviewing and publishing it must leave the file byte-identical.
 */
export const LAB_NOTE_PATH = "2026/electrolysis.md";
export const LAB_NOTE_FIGURE = "2026/assets/図 1 (試料).png";

export const LAB_NOTE = `---
title: 水の電気分解
tags: [electrolysis]
x-instrument: {model: "PS-3000", serial: 42}  # unknown key, kept verbatim
---

# Electrolysis of H<sub>2</sub>O

Applied $V = 1.23$ V across H<sub>2</sub>O; budget \\$100 for $a*b*c$ electrodes.

| Sample | Note |
| :-- | --: |
| A | line 1<br>line 2 |
| H<sub>2</sub>O | \`$PATH\` and $x^2$ |

\`\`\`bash
echo "$HOME costs $5"
\`\`\`

<details>
<summary>Raw log</summary>

voltage trace attached

</details>

The paragraph right after details.

<figure><img src="assets/図 1 (試料).png" width="60%"><figcaption>図 1 (試料)</figcaption></figure>

Distant paragraph: the final yield was 87 %.
`;
