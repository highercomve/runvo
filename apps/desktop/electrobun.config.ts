import type { ElectrobunConfig } from "electrobun";
import { version } from "../../package.json";

export default {
  app: { name: "Runvo", identifier: "dev.runvo.desktop", version },
  build: {
    mainProcess: "bun",
    bun: { entrypoint: "src/index.ts" },
    copy: { "src/icon.png": "views/icon.png" },
    linux: { bundleCEF: false, icon: "icon.png" },
  },
  // Closing the window leaves Runvo in the tray.
  runtime: { exitOnLastWindowClosed: false },
} satisfies ElectrobunConfig;
