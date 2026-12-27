import { statfs } from "node:fs/promises";
import type { Disk, RunnerSettings } from "../interfaces";

const mb = 1_000_000;

export function makeDisk(settings: RunnerSettings): Disk {
  const measure = async () => {
    const { bavail, blocks, bsize, ffree, files } = await statfs(settings.filesFolder);
    return {
      mb: (bavail * bsize) / mb,
      totalMb: (blocks * bsize) / mb,
      inodesPercent: files ? (100 * ffree) / files : 100,
    };
  };
  return {
    async free() {
      const { mb, inodesPercent } = await measure();
      return { mb, inodesPercent };
    },
    watch(tooFull) {
      let active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let previous: "low" | "emergency" | undefined;
      const sample = async () => {
        try {
          const { mb, totalMb, inodesPercent } = await measure();
          if (!active) return;
          const level = mb < Math.min(5_000, totalMb * 0.03) || inodesPercent < 3 ? "emergency" : mb < Math.min(20_000, totalMb * 0.1) || inodesPercent < 10 ? "low" : undefined;
          if (level && level !== previous) tooFull(level);
          previous = level;
        } finally {
          if (active) timer = setTimeout(poll, 1_000);
        }
      };
      const poll = () => {
        void sample().catch(() => {});
      };
      poll();
      return () => {
        active = false;
        clearTimeout(timer);
      };
    },
  };
}
