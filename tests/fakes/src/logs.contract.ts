import { expect, test } from "bun:test";
import { id, type LogLine } from "@runvo/core";
import type { LogStore } from "@runvo/ports";

const execution = id<"execution">().parse("01900000-0000-7000-8000-000000000001");
const line = (position: number): LogLine => ({ at: 1, position, stream: "out", text: "line" });

export function logsContract(name: string, open: () => LogStore) {
  test(`${name}: a rejected batch writes nothing`, async () => {
    const logs = open();
    await logs.create(execution);
    await expect(logs.append(execution, [line(0), line(2)])).rejects.toThrow();
    expect(await logs.read(execution, 0, 5)).toEqual([]);
    await logs.append(execution, [line(0)]);
  });
  test(`${name}: cannot confirm outside the stored and confirmed positions`, async () => {
    const logs = open();
    await logs.create(execution);
    await expect(logs.confirm(execution, 1)).rejects.toThrow();
    await logs.append(execution, [line(0)]);
    await logs.confirm(execution, 1);
    await expect(logs.confirm(execution, 0)).rejects.toThrow();
    expect((await logs.compare(execution, 0)).ok).toBe(false);
    expect(await logs.read(execution, 0, 5)).toEqual([line(0)]);
  });
  test(`${name}: compare prepares a missing empty log and rejects a missing nonempty log`, async () => {
    const logs = open();
    expect((await logs.compare(execution, 1)).ok).toBe(false);
    expect((await logs.compare(execution, 0)).ok).toBe(true);
    expect(await logs.read(execution, 0, 5)).toEqual([]);
  });
  test(`${name}: gives the confirmed number of every log that is kept`, async () => {
    const logs = open();
    expect(await logs.numbers()).toEqual({ ok: true, value: new Map() });
    const other = id<"execution">().parse("01900000-0000-7000-8000-000000000002");
    const removed = id<"execution">().parse("01900000-0000-7000-8000-000000000003");
    for (const one of [execution, other, removed]) await logs.create(one);
    await logs.append(execution, [line(0), line(1)]);
    await logs.confirm(execution, 1);
    await logs.remove(removed);
    const numbers = await logs.numbers();
    expect(numbers.ok && [...numbers.value].sort()).toEqual([
      [execution, 1],
      [other, 0],
    ]);
  });
  test(`${name}: cannot create a log again after retention`, async () => {
    const logs = open();
    await logs.create(execution);
    await logs.remove(execution);
    await expect(logs.create(execution)).rejects.toThrow();
    expect((await logs.compare(execution, 0)).ok).toBe(false);
  });
}
