import { expect, test } from "bun:test";
import { App, browserDevice } from "./index";

test("web package exports App and browserDevice", () => {
  expect(typeof App).toBe("function");
  expect(typeof browserDevice.remember.get).toBe("function");
  expect(typeof browserDevice.remember.set).toBe("function");
});
