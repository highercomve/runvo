import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { onPoint } from "@runvo/core";
import { plugin } from "bun";

const arm = process.env.RUNVO_C1_ARM;

if (arm) {
  onPoint((point) => {
    if (!existsSync(arm) || readFileSync(arm, "utf8") !== point) return;
    unlinkSync(arm);
    writeFileSync(`${arm}.hit`, point);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
  });
}

plugin({
  name: "c2-disk-point",
  setup(build) {
    build.onLoad({ filter: /runner\/src\/start\/follow\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      const before =
        'if (row.reason === "disk" || row.signIn || row.cliQuestion || row.imageCheck) {';
      if (source.split(before).length !== 2) throw new Error("The disk stop point moved.");
      const after = `${before} reached("runner.before_signal");${process.env.RUNVO_C1_MUTATION === "c2-disk-recover" ? " return;" : ""}`;
      return { loader: "ts", contents: source.replace(before, after) };
    });
    if (process.env.RUNVO_C1_MUTATION === "c2-private-cleanup") {
      build.onLoad({ filter: /runner\/src\/files\/index\.ts$/ }, ({ path }) => {
        const source = readFileSync(path, "utf8");
        const before = "if (what.privateOnly) {";
        if (source.split(before).length !== 2) throw new Error("The private cleanup rule moved.");
        return {
          loader: "ts",
          contents: source.replace(before, "if (what.privateOnly) { return;"),
        };
      });
    }
    if (process.env.RUNVO_C1_MUTATION === "c2-disk-stop") {
      build.onLoad({ filter: /runner\/src\/start\/runner\.ts$/ }, ({ path }) => {
        const source = readFileSync(path, "utf8");
        const before = 'if (level !== "emergency") {';
        if (source.split(before).length !== 2) throw new Error("The emergency stop rule moved.");
        return { loader: "ts", contents: source.replace(before, "if (true) {") };
      });
    }
  },
});
