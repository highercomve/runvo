import { afterAll, test } from "bun:test";
import { chromium } from "@playwright/test";
import { cases } from "./cases.test";
import { testServer } from "./server.test";

const built = await Bun.build({
  entrypoints: [`${import.meta.dir}/cases.test.ts`, `${import.meta.dir}/browser.ts`],
  target: "browser",
  splitting: true,
  naming: "[name].[ext]",
  define: { "process.env.NODE_ENV": '"test"' },
});

const server = testServer(
  Object.fromEntries(built.outputs.map((file) => [file.path.replace(/^\./, ""), file])),
);

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(server.url);
afterAll(async () => {
  await browser.close();
  server.stop();
});

for (const name of Object.keys(cases))
  test(`in a browser: ${name}`, () =>
    page.evaluate(async (name) => {
      const [{ run }, { browserPlatform }] = await Promise.all(
        ["/cases.test.js", "/browser.js"].map((file) => import(file)),
      );
      await run(name, location.origin, browserPlatform());
    }, name));
