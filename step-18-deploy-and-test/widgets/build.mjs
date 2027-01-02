import { rmSync } from "node:fs";
import { spawnSync } from "node:child_process";

// One Vite build per widget. A single build with three entries lets Rollup
// split shared code (React, the jsx runtime) into separate chunks, which the
// single-file plugin cannot inline; one entry per build has nothing to split,
// so each widget really is one self-contained HTML file.
const widgets = ["orders-table", "sales-chart", "order-form", "task-status"];

rmSync("widgets/generated", { recursive: true, force: true });
for (const widget of widgets) {
  const result = spawnSync(
    process.execPath,
    ["node_modules/vite/bin/vite.js", "build", "--config", "widgets/vite.config.ts"],
    { stdio: "inherit", env: { ...process.env, WIDGET: widget } },
  );
  if (result.status !== 0) process.exit(result.status ?? 1);
}
