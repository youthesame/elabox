import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Relative `base`: the same build serves the local workbench at `/` and the relay PWA at `/s/<url-key>/`.
export default defineConfig({
  base: "./",
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 4000, // in kB; the relay carries at most 7 MiB per file
    rolldownOptions: { checks: { eval: false } }, // 3Dmol.js has one, for callbacks named in HTML: never reached here
  },
});
