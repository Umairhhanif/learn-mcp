import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    alias: {
      // The MCP SDK imports "zod/v4" while our own code imports "zod". Both are
      // the same Zod 4, but as separate entry points they initialize twice and
      // the Worker crashes at startup with "ZodLazy is not a constructor".
      // Aliasing makes every import resolve to the one module.
      "zod/v4": "zod",
    },
  },
});
