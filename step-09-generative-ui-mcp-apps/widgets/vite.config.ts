import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const root = fileURLToPath(new URL(".", import.meta.url));

// Each widget is bundled into one self-contained HTML file: the chat's iframe
// sandbox blocks every script and style from outside, so React and the CSS must
// be inlined. The Worker imports the generated HTML as text and serves it as a
// ui:// resource.
//
// widgets/build.mjs runs this config once per widget (WIDGET=orders-table,
// ...), because a multi-entry build would split shared code into chunks that
// cannot be inlined. It also clears the output folder.
const widget = process.env.WIDGET;

export default defineConfig({
  root,
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: "generated",
    emptyOutDir: false,
    rollupOptions: widget
      ? { input: { [widget]: resolve(root, `${widget}.html`) } }
      : undefined,
  },
});
