import { expect, test } from "bun:test";
import { localTimes } from "./localTimes";

test("exact times of the server become the reader's own, and other text stays", () => {
  const shown = localTimes(
    "Stopped by Owner · App · 2026-12-31T12:00:00.000Z · Release 2026-12-31",
  );
  expect(shown).toMatch(/^Stopped by Owner · App · .*Dec.* · Release 2026-12-31$/);
  expect(shown).not.toContain("T12:00");
});
