const files = import.meta.glob<string>(
  [
    "../node_modules/pdfjs-dist/cmaps/*.bcmap",
    "../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}",
    "../node_modules/pdfjs-dist/wasm/{openjpeg,jbig2}.wasm",
  ],
  { query: "?url&inline", import: "default", eager: true },
);
export const DATA = new Map(Object.entries(files).map(([path, url]) => [path.split("/").pop()!, url]));
