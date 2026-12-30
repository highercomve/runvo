import { expect, test } from "bun:test";
import { serveLocked } from "./locked";

test("a server whose volumes don't fit only says why", async () => {
  const server = serveLocked('This volume belongs to <b>"another"</b> installation.', {
    port: 0,
    hostname: "127.0.0.1",
  });
  const page = await (await fetch(server.url)).text();
  expect(page).toContain("belongs to &#60;b&#62;");
  const answer = await fetch(new URL("/api/project.list", server.url));
  expect(answer.status).toBe(423);
  expect(await answer.json()).toMatchObject({ ok: false, problems: [{ code: "locked" }] });
  await server.stop(true);
});
