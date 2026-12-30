/**
 * `srcDoc` for the sandboxed HTML previews (remote entries, notes being read). The CSP forbids
 * scripts and any non-local image; the text is set by the same prose.css as in the editor, on a repetition of the
 * app's theme tokens (styles.css — the iframe cannot see them), so a preview reads as part of the sheet around it
 * and never flashes white.
 */
import katex from "katex";
import interUrl from "./fonts/InterVariable.woff2?url";
import prose from "./prose.css?raw";
import type { Theme } from "./ui.tsx";

/** `data:`: how a paired device gets its images. In an `<img>` an SVG runs no script, whatever its URL. */
export const SRCDOC_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data: blob:; font-src 'self'; style-src 'unsafe-inline'">`;

/** The tokens of styles.css that prose.css uses, by name. */
export const PALETTE = {
  dark: {
    fg: "#e8e8e8",
    muted: "#a3a3a3",
    line: "#2e2e2e",
    "line-strong": "#444444",
    hover: "rgba(255, 255, 255, 0.05)",
    sunken: "#171717",
    warn: "#e3b05a",
  },
  light: {
    fg: "#222222",
    muted: "#5c5c5c",
    line: "#e2e2e2",
    "line-strong": "#cccccc",
    hover: "rgba(0, 0, 0, 0.045)",
    sunken: "#f7f7f7",
    warn: "#a86400",
  },
};

/** styles.css `--ui` / `--mono` and its "Elabox Inter" face (same-origin: the frames are `allow-same-origin`). */
export const UI_FONT = `"Elabox Inter", "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Noto Sans JP", "Noto Sans CJK JP", "Yu Gothic UI", system-ui, sans-serif`;
export const MONO_FONT = `ui-monospace, SFMono-Regular, "SF Mono", Menlo, "Cascadia Mono", Consolas, "Liberation Mono", monospace`;
export const INTER_FACE = `@font-face{font-family:"Elabox Inter";src:url("${interUrl}") format("woff2");font-weight:100 900;font-style:normal;font-display:block;font-feature-settings:"cv05" 1,"cv08" 1}`;

const css = (t: Theme) => `${INTER_FACE}
:root{color-scheme:${t};${Object.entries(PALETTE[t])
  .map(([k, v]) => `--${k}:${v};`)
  .join("")}--soft:color-mix(in srgb,var(--fg) 80%,transparent);--ui:${UI_FONT};--mono:${MONO_FONT}}
*{box-sizing:border-box}
body{display:flow-root;margin:0;-webkit-font-smoothing:antialiased}
img{cursor:zoom-in}a img{cursor:pointer}
${prose}`;

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A themed, script-less document around trusted-as-data `html` (the sandbox + CSP are the security boundary). */
export const previewDoc = (html: string, theme: Theme) =>
  `<!doctype html>${SRCDOC_CSP}<link rel="preload" href="${escapeHtml(interUrl)}" as="font" type="font/woff2" crossorigin><style>${css(theme)}</style><body class="doc">${html}`;

/** What holds no math, and then the math itself: `$$…$$` and `$…$` within a run of text (`<br>` is a line end in it). */
const MATH_RE = new RegExp(
  [
    /<!--[\s\S]*?-->/,
    /<(code|pre|script|style|textarea|math)\b[\s\S]*?<\/\1\s*>/,
    /<\/?[a-z](?:"[^"]*"|'[^']*'|[^"'>])*>/,
    /(\\\$)/,
    /\$\$((?:\\[^<]|<br\s*\/?>|\$(?!\$)|[^$<\\])+)\$\$/,
    /\$((?:\\[^<]|[^\s$<\\])(?:(?:\\[^<]|[^$<\\])*(?:\\[^<]|[^\s$<\\]))?)\$(?!\d)/,
  ]
    .map((r) => r.source)
    .join("|"),
  "gi",
);
/** `html` with its TeX drawn as MathML here, for a document that runs no script; `\$` is a dollar sign. */
export function renderMath(html: string): string {
  const text = document.createElement("textarea");
  return html.replace(MATH_RE, (all, _el, dollar?: string, display?: string, inline?: string) => {
    if (dollar) return "$";
    const tex = display ?? inline;
    if (tex === undefined) return all;
    text.innerHTML = tex.replace(/<br[^>]*>/gi, "\n");
    try {
      return katex.renderToString(text.value, {
        displayMode: display !== undefined,
        throwOnError: false,
        output: "mathml",
      });
    } catch {
      return all;
    }
  });
}
