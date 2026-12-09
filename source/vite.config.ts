import { defineConfig } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  base: "./",
  build: {
    // GitHub Pages serves the repository root (branch main, path /).
    outDir: path.resolve(root, ".."),
    emptyOutDir: false,
    sourcemap: true,
    assetsDir: "assets",
  },
});
