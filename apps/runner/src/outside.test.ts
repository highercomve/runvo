import { expect, test } from "bun:test";
import { outsideAddresses } from "./outside";

test("an unknown outside address isn't the same as none", () => {
  expect(outsideAddresses()).toEqual({});
  expect(outsideAddresses("unknown")).toEqual({});
  expect(outsideAddresses("")).toEqual({ outsideAddresses: [] });
  expect(outsideAddresses("1.2.3.4, 5.6.7.8")).toEqual({
    outsideAddresses: ["1.2.3.4", "5.6.7.8"],
  });
});
