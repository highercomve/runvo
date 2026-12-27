import { expect, test } from "bun:test";
import { addressInventory, maxAge, readInterval } from "./addresses";

test("address inventory retries every ten minutes and stops using a day-old failed read", async () => {
  let time = 0;
  let readings = 0;
  let response: string[] | undefined;
  const saved: number[] = [];
  const inventory = addressInventory(
    () => time,
    async () => {
      readings++;
      if (!response) throw new Error("Reader unavailable");
      return response;
    },
    ({ readAt }) => saved.push(readAt),
  );
  expect(await inventory()).toBeUndefined();
  time = readInterval - 1;
  expect(await inventory()).toBeUndefined();
  expect(readings).toBe(1);
  time = readInterval;
  response = ["192.0.2.4", "::1", "192.0.2.4"];
  expect(await inventory()).toEqual(["192.0.2.4", "::1"]);
  response = undefined;
  time += maxAge - 1;
  expect(await inventory()).toEqual(["192.0.2.4", "::1"]);
  time += 2;
  expect(await inventory()).toBeUndefined();
  time += readInterval;
  response = ["192.0.2.5"];
  expect(await inventory()).toEqual(["192.0.2.5"]);
  expect(saved).toEqual([readInterval, time]);
});
