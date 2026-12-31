import { refuse } from "@runvo/core";
import { makeMask } from "@runvo/db";
import type { Vault } from "@runvo/ports";

/**
 * Keeps the values in memory and masks like the real one. `damage`: nothing can be opened any more.
 */
export function fakeVault(): Vault & { damage(): void } {
  const boxes = new Map<string, string>();
  let damaged = false;
  const notHere = () => {
    throw new Error("The fake vault has no recovery key.");
  };
  return {
    seal(value, id, version) {
      const box = `box ${boxes.size + 1} of ${id}/${version}`;
      boxes.set(box, value);
      return box;
    },
    open(box, id, version) {
      const value = boxes.get(box);
      if (damaged || value === undefined || !box.endsWith(` of ${id}/${version}`))
        throw new Error("This box can't be opened.");
      return value;
    },
    mask: makeMask,
    damage() {
      damaged = true;
    },
    makeRecovery: notHere,
    stageRecovery: () => refuse("unavailable", "The fake vault has no recovery key."),
    activateRecovery: notHere,
  };
}
