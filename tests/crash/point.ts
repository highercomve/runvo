import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { onPoint } from "@runvo/core";

const arm = process.env.RUNVO_C1_ARM;

if (arm) {
  onPoint((point) => {
    if (!existsSync(arm)) return;
    if (point !== readFileSync(arm, "utf8")) return;
    unlinkSync(arm);
    writeFileSync(`${arm}.hit`, point);
    process.kill(process.pid, "SIGKILL");
  });
}
