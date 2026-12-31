import { describe, expect, test } from "bun:test";
import {
  type Group,
  type Pipeline,
  pipeline as pipelineSchema,
  type Step,
  type StepName,
} from "../types";
import { pipelineEdit } from "./edit";
import { pipelineText } from "./text";

function script(
  id: StepName,
  extra: Partial<Extract<Step, { type: "script" }>> = {},
): Extract<Step, { type: "script" }> {
  return { id, type: "script", image: "node:24", run: "echo ok", ...extra };
}

function agent(
  id: StepName,
  extra: Partial<Extract<Step, { type: "agent" }>> = {},
): Extract<Step, { type: "agent" }> {
  return { id, type: "agent", agent: "claude", prompt: "do work", ...extra };
}

function approval(
  id: StepName,
  extra: Partial<Extract<Step, { type: "approval" }>> = {},
): Extract<Step, { type: "approval" }> {
  return { id, type: "approval", message: "Continue?", ...extra };
}

function sample(): Pipeline {
  return {
    version: 1,
    name: "Sample",
    inputs: { topic: { type: "string", required: true } },
    steps: [
      script("setup"),
      agent("review", {
        prompt: "Check ${{ steps.setup.output }} for ${{ inputs.topic }}",
      }),
      approval("gate", {
        when: { "steps.review.status": "succeeded" },
        message: "Ship ${{ steps.review.output }}?",
        show: ["steps.review.output"],
      }),
    ],
  };
}

function isGroup(item: Step | Group): item is Group {
  return "parallel" in item;
}

function allIds(p: Pipeline): StepName[] {
  const ids: StepName[] = [];
  for (const item of p.steps) {
    ids.push(item.id);
    if (isGroup(item)) {
      for (const m of item.parallel) ids.push(m.id);
    }
  }
  return ids;
}

function allStepIds(p: Pipeline): StepName[] {
  const ids: StepName[] = [];
  for (const item of p.steps) {
    if (isGroup(item)) {
      for (const m of item.parallel) ids.push(m.id);
    } else {
      ids.push(item.id);
    }
  }
  return ids;
}

describe("pipelineEdit.apply", () => {
  test("never mutates the input pipeline", () => {
    const p = sample();
    const snap = structuredClone(p);
    const res = pipelineEdit.apply(p, { do: "rename", step: "setup", to: "init" });
    expect(res.ok).toBe(true);
    expect(p).toEqual(snap);
  });

  test("add supports first, last, before, after, and beside", () => {
    const p = sample();

    const first = pipelineEdit.apply(p, { do: "add", step: script("pre"), at: "first" });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.value.steps[0]?.id).toBe("pre");

    const last = pipelineEdit.apply(p, { do: "add", step: script("post"), at: "last" });
    expect(last.ok).toBe(true);
    if (last.ok) expect(last.value.steps[last.value.steps.length - 1]?.id).toBe("post");

    const before = pipelineEdit.apply(p, {
      do: "add",
      step: script("mid"),
      at: { before: "review" },
    });
    expect(before.ok).toBe(true);
    if (before.ok)
      expect(before.value.steps.map((s) => s.id)).toEqual(["setup", "mid", "review", "gate"]);

    const after = pipelineEdit.apply(p, {
      do: "add",
      step: script("after-rev"),
      at: { after: "review" },
    });
    expect(after.ok).toBe(true);
    if (after.ok)
      expect(after.value.steps.map((s) => s.id)).toEqual(["setup", "review", "after-rev", "gate"]);

    const beside = pipelineEdit.apply(p, {
      do: "add",
      step: script("lint"),
      at: { beside: "review" },
    });
    expect(beside.ok).toBe(true);
    if (beside.ok) {
      const grp = beside.value.steps[1];
      expect(grp && isGroup(grp)).toBe(true);
      if (grp && isGroup(grp)) {
        expect(grp.id).toBe("review-lint");
        expect(grp.parallel.map((m) => m.id)).toEqual(["review", "lint"]);
      }

      const join = pipelineEdit.apply(beside.value, {
        do: "add",
        step: script("vet"),
        at: { beside: "review" },
      });
      expect(join.ok).toBe(true);
      if (join.ok) {
        const g2 = join.value.steps[1];
        expect(g2 && isGroup(g2)).toBe(true);
        if (g2 && isGroup(g2)) {
          expect(g2.id).toBe("review-lint");
          expect(g2.parallel.map((m) => m.id)).toEqual(["review", "vet", "lint"]);
        }
      }
    }
  });

  test("add generates unique valid group ids even on collisions", () => {
    const p: Pipeline = {
      version: 1,
      name: "Collide",
      steps: [{ id: "a-b", parallel: [script("x"), script("y")] }, script("a")],
    };
    const res = pipelineEdit.apply(p, { do: "add", step: script("b"), at: { beside: "a" } });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const ids = allIds(res.value);
      expect(new Set(ids).size).toBe(ids.length);
      const grp = res.value.steps[1];
      expect(grp && isGroup(grp)).toBe(true);
      if (grp && isGroup(grp)) {
        expect(grp.id).toBe("a-b-2");
      }
    }
  });

  test("add refuses duplicate id, missing target, and invalid step", () => {
    const p = sample();
    expect(pipelineEdit.apply(p, { do: "add", step: script("setup"), at: "last" }).ok).toBe(false);
    expect(pipelineEdit.apply(p, { do: "add", step: script("x"), at: { after: "nope" } }).ok).toBe(
      false,
    );
    const badStep = { id: "Bad Name", type: "script", image: "node:24", run: "echo" } as Step;
    expect(pipelineEdit.apply(p, { do: "add", step: badStep, at: "last" }).ok).toBe(false);
  });

  test("move unwraps a group to a plain step and moves group when", () => {
    const p: Pipeline = {
      version: 1,
      name: "Grouped",
      steps: [
        script("prep"),
        {
          id: "checks",
          when: { "steps.prep.status": "succeeded" },
          parallel: [script("lint"), script("test")],
        },
      ],
    };
    const res = pipelineEdit.apply(p, { do: "move", step: "lint", at: "last" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.steps.map((s) => s.id)).toEqual(["prep", "test", "lint"]);
      const testStep = res.value.steps[1];
      expect(testStep && !isGroup(testStep)).toBe(true);
      if (testStep && !isGroup(testStep)) {
        expect(testStep.when).toEqual({ "steps.prep.status": "succeeded" });
      }
    }
  });

  test("move or remove drops fail_fast on unwrap and gives actionable advice on conflicting when", () => {
    const ff: Pipeline = {
      version: 1,
      name: "FF",
      steps: [{ id: "g", fail_fast: true, parallel: [script("a"), script("b")] }],
    };
    const r1 = pipelineEdit.apply(ff, { do: "remove", step: "a" });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.value.steps.map((s) => s.id)).toEqual(["b"]);
    }

    const r1Move = pipelineEdit.apply(ff, { do: "move", step: "a", at: "last" });
    expect(r1Move.ok).toBe(true);
    if (r1Move.ok) {
      expect(r1Move.value.steps.map((s) => s.id)).toEqual(["b", "a"]);
    }

    const conflict: Pipeline = {
      version: 1,
      name: "Conflict",
      steps: [
        script("prep"),
        {
          id: "g",
          when: { "steps.prep.status": "succeeded" },
          parallel: [script("a"), script("b", { when: { "steps.prep.status": "failed" } })],
        },
      ],
    };
    const r2 = pipelineEdit.apply(conflict, { do: "remove", step: "a" });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.problems[0]?.text).toContain("when");
      expect(r2.problems[0]?.text).toContain("Remove one of the two conditions first");
    }
  });

  test("move before dependency is allowed and reported by compile", () => {
    const p = sample();
    const moved = pipelineEdit.apply(p, { do: "move", step: "review", at: "first" });
    expect(moved.ok).toBe(true);
    if (moved.ok) {
      const compiled = pipelineText.compile(moved.value);
      expect(compiled.ok).toBe(false);
    }
  });

  test("move refuses self-relative target and missing step", () => {
    const p = sample();
    expect(pipelineEdit.apply(p, { do: "move", step: "setup", at: { before: "setup" } }).ok).toBe(
      false,
    );
    expect(pipelineEdit.apply(p, { do: "move", step: "setup", at: { beside: "setup" } }).ok).toBe(
      false,
    );
    expect(pipelineEdit.apply(p, { do: "move", step: "missing", at: "last" }).ok).toBe(false);
    expect(pipelineEdit.apply(p, { do: "move", step: "setup", at: { after: "missing" } }).ok).toBe(
      false,
    );
  });

  test("remove refuses last step and missing step", () => {
    const single: Pipeline = { version: 1, name: "One", steps: [script("only")] };
    expect(pipelineEdit.apply(single, { do: "remove", step: "only" }).ok).toBe(false);
    expect(pipelineEdit.apply(sample(), { do: "remove", step: "missing" }).ok).toBe(false);
  });

  test("rename updates all references without touching longer prefixes or prose", () => {
    const p: Pipeline = {
      version: 1,
      name: "Rename test",
      workspace: { connection: "gh", repo: "${{ steps.build.output }}", ref: "main" },
      concurrency: { key: "k-${{ steps.build.output }}", on_conflict: "queue" },
      steps: [
        script("build"),
        script("build-v2"),
        script("builder"),
        script("use", {
          env: {
            A: "${{ steps.build.output }}",
            B: "${{ steps.build-v2.output }}",
            C: "${{ steps.builder.output }}",
            D: "literal steps.build.output stays",
          },
          when: {
            "steps.build.status": "succeeded",
            "steps.build-v2.status": "succeeded",
          },
        }),
        {
          id: "g",
          when: { "steps.build.output.ok": true },
          parallel: [
            agent("rev", {
              prompt:
                "Compare ${{ steps.build.output }} and ${{ steps.builder.output }}. Prose: steps.build.status",
            }),
            approval("ok", {
              message: "Approve ${{ steps.build.output }}?",
              show: ["steps.build.output", "steps.build-v2.output"],
            }),
          ],
        },
      ],
    };

    const res = pipelineEdit.apply(p, { do: "rename", step: "build", to: "compile" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const next = res.value;
    expect(next.steps[0]?.id).toBe("compile");
    expect(next.workspace?.repo).toBe("${{ steps.compile.output }}");
    expect(next.concurrency?.key).toBe("k-${{ steps.compile.output }}");

    const useStep = next.steps[3];
    if (useStep && !isGroup(useStep) && useStep.type === "script") {
      expect(useStep.env).toEqual({
        A: "${{ steps.compile.output }}",
        B: "${{ steps.build-v2.output }}",
        C: "${{ steps.builder.output }}",
        D: "literal steps.build.output stays",
      });
      expect(useStep.when).toEqual({
        "steps.compile.status": "succeeded",
        "steps.build-v2.status": "succeeded",
      });
    }

    const grp = next.steps[4];
    expect(grp && isGroup(grp)).toBe(true);
    if (grp && isGroup(grp)) {
      expect(grp.when).toEqual({ "steps.compile.output.ok": true });
      const rev = grp.parallel[0];
      const ok = grp.parallel[1];
      if (rev?.type === "agent") {
        expect(rev.prompt).toBe(
          "Compare ${{ steps.compile.output }} and ${{ steps.builder.output }}. Prose: steps.build.status",
        );
      }
      if (ok?.type === "approval") {
        expect(ok.message).toBe("Approve ${{ steps.compile.output }}?");
        expect(ok.show).toEqual(["steps.compile.output", "steps.build-v2.output"]);
      }
    }
  });

  test("rename refuses collision, invalid name, and missing step", () => {
    const p = sample();
    expect(pipelineEdit.apply(p, { do: "rename", step: "setup", to: "review" }).ok).toBe(false);
    expect(pipelineEdit.apply(p, { do: "rename", step: "setup", to: "Bad Name" }).ok).toBe(false);
    expect(pipelineEdit.apply(p, { do: "rename", step: "missing", to: "other" }).ok).toBe(false);
  });

  test("change supports dotted paths, undefined removal, and refuses unknown fields", () => {
    const p = sample();
    const changed = pipelineEdit.apply(p, {
      do: "change",
      step: "review",
      fields: { "interaction.timeout": "30m", "resources.cpu": 2 },
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;

    const rev = changed.value.steps[1];
    expect(rev && !isGroup(rev) && rev.type === "agent").toBe(true);
    if (rev && !isGroup(rev) && rev.type === "agent") {
      expect(rev.interaction?.timeout).toBe("30m");
      expect(rev.resources?.cpu).toBe(2);
    }

    const removed = pipelineEdit.apply(changed.value, {
      do: "change",
      step: "review",
      fields: { "interaction.timeout": undefined, "resources.cpu": undefined },
    });
    expect(removed.ok).toBe(true);
    if (removed.ok) {
      const rev2 = removed.value.steps[1];
      if (rev2 && !isGroup(rev2) && rev2.type === "agent") {
        expect(rev2.interaction).toBeUndefined();
        expect(rev2.resources).toBeUndefined();
      }
    }

    const unknown = pipelineEdit.apply(p, {
      do: "change",
      step: "review",
      fields: { bogus_field: 123 },
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.problems[0]?.text.toLowerCase()).toContain("unknown field");

    const unknownNested = pipelineEdit.apply(p, {
      do: "change",
      step: "review",
      fields: { "interaction.nope": "x" },
    });
    expect(unknownNested.ok).toBe(false);
    if (!unknownNested.ok)
      expect(unknownNested.problems[0]?.text.toLowerCase()).toContain("unknown field");

    expect(pipelineEdit.apply(p, { do: "change", step: "review", fields: { id: "new" } }).ok).toBe(
      false,
    );
    expect(
      pipelineEdit.apply(p, { do: "change", step: "review", fields: { type: "script" } }).ok,
    ).toBe(false);
    expect(
      pipelineEdit.apply(p, { do: "change", step: "missing", fields: { prompt: "x" } }).ok,
    ).toBe(false);
  });

  test("settings updates and clears fields, and refuses unknown or reserved fields", () => {
    const p = sample();
    const res = pipelineEdit.apply(p, {
      do: "settings",
      fields: { name: "Renamed", inputs: undefined },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.name).toBe("Renamed");
      expect(res.value.inputs).toBeUndefined();
    }

    const bad = pipelineEdit.apply(p, {
      do: "settings",
      fields: { unknown_setting: true } as unknown as Partial<Omit<Pipeline, "steps" | "version">>,
    });
    expect(bad.ok).toBe(false);
  });
});

describe("pipelineEdit.places", () => {
  test("returns all places for new and omits no-ops and refused moves for existing steps", () => {
    const p = sample();
    const newPlaces = pipelineEdit.places(p, "new");
    expect(newPlaces).toContain("first");
    expect(newPlaces).toContain("last");
    expect(newPlaces).toContainEqual({ beside: "setup" });

    const single: Pipeline = { version: 1, name: "One", steps: [script("only")] };
    expect(pipelineEdit.places(single, "only")).toEqual([]);
    expect(pipelineEdit.places(p, "missing")).toEqual([]);

    const ff: Pipeline = {
      version: 1,
      name: "FF",
      steps: [{ id: "g", fail_fast: true, parallel: [script("a"), script("b")] }],
    };
    const ffPlaces = pipelineEdit.places(ff, "a");
    for (const place of ffPlaces) {
      expect(pipelineEdit.apply(ff, { do: "move", step: "a", at: place }).ok).toBe(true);
    }
  });
});

describe("pipelineEdit.difference", () => {
  test("returns empty list when pipelines mean the same", () => {
    const a = sample();
    const b: Pipeline = {
      name: a.name,
      version: 1,
      steps: structuredClone(a.steps),
      inputs: structuredClone(a.inputs),
    };
    expect(pipelineEdit.difference(a, b)).toEqual([]);
  });

  test("reports settings, add, remove, move, rename, and field changes", () => {
    const p = sample();

    const renamed = pipelineEdit.apply(p, { do: "rename", step: "setup", to: "init" });
    expect(renamed.ok).toBe(true);
    if (renamed.ok) {
      const diff = pipelineEdit.difference(p, renamed.value);
      expect(diff).toContainEqual({ step: "init", field: "id", before: "setup", after: "init" });
    }

    const added = pipelineEdit.apply(p, { do: "add", step: script("extra"), at: "last" });
    if (added.ok) {
      const diff = pipelineEdit.difference(p, added.value);
      expect(diff).toContainEqual({
        step: "extra",
        field: "step",
        before: undefined,
        after: "extra",
      });
    }

    const removed = pipelineEdit.apply(p, { do: "remove", step: "gate" });
    if (removed.ok) {
      const diff = pipelineEdit.difference(p, removed.value);
      expect(diff).toContainEqual({
        step: "gate",
        field: "step",
        before: "gate",
        after: undefined,
      });
    }

    const moved = pipelineEdit.apply(p, { do: "move", step: "gate", at: "first" });
    if (moved.ok) {
      const diff = pipelineEdit.difference(p, moved.value);
      const posLines = diff.filter((d) => d.field === "position");
      expect(posLines).toEqual([
        { step: "gate", field: "position", before: "after review", after: "first" },
      ]);
    }

    // Removing the first step of many reports only that removal, not shifted rows.
    const many: Pipeline = {
      version: 1,
      name: "Many",
      steps: Array.from({ length: 10 }, (_, i) => script(`s${i}`)),
    };
    const trimmed = pipelineEdit.apply(many, { do: "remove", step: "s0" });
    expect(trimmed.ok).toBe(true);
    if (trimmed.ok) {
      expect(pipelineEdit.difference(many, trimmed.value)).toEqual([
        { step: "s0", field: "step", before: "s0", after: undefined },
      ]);
    }

    // Rename + change in one go is recognised by same neighbours and type.
    const renamedRev = pipelineEdit.apply(p, { do: "rename", step: "review", to: "check" });
    expect(renamedRev.ok).toBe(true);
    if (renamedRev.ok) {
      // Only the renamed step appears; gate's updated references are ignored.
      expect(pipelineEdit.difference(p, renamedRev.value)).toEqual([
        { step: "check", field: "id", before: "review", after: "check" },
      ]);

      const renamedAndChanged = pipelineEdit.apply(renamedRev.value, {
        do: "change",
        step: "check",
        fields: { timeout: "30m" },
      });
      expect(renamedAndChanged.ok).toBe(true);
      if (renamedAndChanged.ok) {
        const diff = pipelineEdit.difference(p, renamedAndChanged.value);
        expect(diff).toContainEqual({
          step: "check",
          field: "id",
          before: "review",
          after: "check",
        });
        expect(diff).toContainEqual({
          step: "check",
          field: "timeout",
          before: undefined,
          after: "30m",
        });
        expect(diff.filter((d) => d.step === "gate")).toEqual([]);
      }
    }

    // Moving a step beside another describes both in plain words.
    const besideRes = pipelineEdit.apply(p, { do: "move", step: "gate", at: { beside: "setup" } });
    if (besideRes.ok) {
      const posLines = pipelineEdit
        .difference(p, besideRes.value)
        .filter((d) => d.field === "position");
      expect(posLines).toEqual([
        { step: "gate", field: "position", before: "after review", after: "beside setup" },
      ]);
    }

    // Unwrapping a group by moving one step out reports only that step as moved.
    const grouped: Pipeline = {
      version: 1,
      name: "Grouped",
      steps: [{ id: "g", parallel: [script("a"), script("b")] }, script("c")],
    };
    const unwrapped = pipelineEdit.apply(grouped, { do: "move", step: "b", at: { after: "a" } });
    if (unwrapped.ok) {
      const posLines = pipelineEdit
        .difference(grouped, unwrapped.value)
        .filter((d) => d.field === "position");
      expect(posLines.length).toBe(1);
    }

    const changed = pipelineEdit.apply(p, {
      do: "change",
      step: "review",
      fields: { "interaction.timeout": "15m" },
    });
    if (changed.ok) {
      const diff = pipelineEdit.difference(p, changed.value);
      expect(diff).toContainEqual({
        step: "review",
        field: "interaction.timeout",
        before: undefined,
        after: "15m",
      });
    }
  });
});

describe("pipelineEdit property tests", () => {
  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 0x100000000;
    };
  }

  test("random edit chains keep schema valid, ids unique, places accepted, steps intact, and yaml round-trips", () => {
    const rand = rng(42);
    const pick = <T>(arr: T[]): T => arr[Math.floor(rand() * arr.length)] as T;

    for (let trial = 0; trial < 20; trial++) {
      let current: Pipeline = {
        version: 1,
        name: `Trial ${trial}`,
        steps: [script(`s0`), script(`s1`), script(`s2`)],
      };
      let nextNum = 3;

      for (let stepIdx = 0; stepIdx < 25; stepIdx++) {
        const yamlBefore = pipelineText.write(current).yaml;
        const stepIds = allStepIds(current);
        const beforeCount = stepIds.length;
        const action = Math.floor(rand() * 5);

        let next: Pipeline | undefined;
        let expectedDelta = 0;

        if (action === 0) {
          const newId = `s${nextNum++}`;
          const offers = pipelineEdit.places(current, "new");
          const place = pick(offers);
          const res = pipelineEdit.apply(current, { do: "add", step: script(newId), at: place });
          expect(res.ok).toBe(true);
          if (res.ok) {
            next = res.value;
            expectedDelta = 1;
            const undone = pipelineEdit.apply(next, { do: "remove", step: newId });
            expect(undone.ok).toBe(true);
            if (undone.ok) {
              expect(allStepIds(undone.value).sort()).toEqual(allStepIds(current).sort());
            }
          }
        } else if (action === 1) {
          const target = pick(stepIds);
          const offers = pipelineEdit.places(current, target);
          if (offers.length === 0) continue;
          const place = pick(offers);
          const res = pipelineEdit.apply(current, { do: "move", step: target, at: place });
          expect(res.ok).toBe(true);
          if (res.ok) {
            next = res.value;
            const posLines = pipelineEdit
              .difference(current, next)
              .filter((d) => d.field === "position");
            expect(posLines.length).toBe(1);
          }
        } else if (action === 2 && stepIds.length > 1) {
          const target = pick(stepIds);
          const res = pipelineEdit.apply(current, { do: "remove", step: target });
          expect(res.ok).toBe(true);
          if (res.ok) {
            next = res.value;
            expectedDelta = -1;
            expect(pipelineEdit.difference(current, next).length).toBe(1);
          }
        } else if (action === 3) {
          const target = pick(stepIds);
          const newId = `r${nextNum++}`;
          const res = pipelineEdit.apply(current, { do: "rename", step: target, to: newId });
          expect(res.ok).toBe(true);
          if (res.ok) {
            next = res.value;
            const undone = pipelineEdit.apply(next, { do: "rename", step: newId, to: target });
            expect(undone.ok).toBe(true);
            if (undone.ok) expect(undone.value).toEqual(current);
          }
        } else {
          const target = pick(stepIds);
          const newName = `Trial ${trial}-${stepIdx}`;
          const res = pipelineEdit.apply(current, { do: "settings", fields: { name: newName } });
          expect(res.ok).toBe(true);
          if (res.ok) {
            next = res.value;
            const undone = pipelineEdit.apply(next, {
              do: "settings",
              fields: { name: current.name },
            });
            expect(undone.ok).toBe(true);
            if (undone.ok) expect(undone.value).toEqual(current);
          }
          // Exercise change on the target step too.
          const changed = pipelineEdit.apply(next ?? current, {
            do: "change",
            step: target,
            fields: { timeout: "10m" },
          });
          expect(changed.ok).toBe(true);
          if (changed.ok) {
            const reverted = pipelineEdit.apply(changed.value, {
              do: "change",
              step: target,
              fields: { timeout: undefined },
            });
            expect(reverted.ok).toBe(true);
            if (reverted.ok) expect(reverted.value).toEqual(next ?? current);
          }
        }

        if (!next) continue;

        expect(pipelineSchema.safeParse(next).success).toBe(true);
        const ids = allIds(next);
        expect(new Set(ids).size).toBe(ids.length);
        expect(allStepIds(next).length).toBe(beforeCount + expectedDelta);

        // Every place offered by places must be accepted by apply.
        for (const sid of allStepIds(next)) {
          for (const place of pipelineEdit.places(next, sid)) {
            expect(pipelineEdit.apply(next, { do: "move", step: sid, at: place }).ok).toBe(true);
          }
        }

        // Write with previous YAML and read back gives the same pipeline.
        const written = pipelineText.write(next, yamlBefore);
        const parsedBack = pipelineText.read(written.yaml);
        expect(parsedBack.ok).toBe(true);
        if (parsedBack.ok) {
          expect(pipelineEdit.difference(parsedBack.value, next)).toEqual([]);
        }

        current = next;
      }
    }
  });
});

test("removing or moving a check preserves a parallel repair and its condition", () => {
  const fix = { agent: "codex", prompt: "Repair the cause." };
  const group: Group = { id: "checks", parallel: [script("one"), script("two")], fix };
  const before: Pipeline = { version: 1, name: "Checks", steps: [group] };
  expect(pipelineEdit.apply(before, { do: "remove", step: "one" })).toEqual({
    ok: true,
    value: { ...before, steps: [{ ...group, parallel: [script("two")] }] },
  });
  expect(pipelineEdit.apply(before, { do: "move", step: "one", at: "last" })).toEqual({
    ok: true,
    value: { ...before, steps: [{ ...group, parallel: [script("two")] }, script("one")] },
  });
  const after = { ...before, steps: [{ ...group, fix: { ...fix, rounds: 3 } }] };
  expect(pipelineEdit.difference(before, after)).toEqual([
    { step: "checks", field: "fix", before: fix, after: { ...fix, rounds: 3 } },
  ]);
});
