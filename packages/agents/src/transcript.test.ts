import { expect, test } from "bun:test";

test("the verification reader keeps memory bounded on a conversation over 100 MB", async () => {
  const code = `
    import { transcript } from "./transcript.ts";
    const before = process.resourceUsage().maxRSS;
    async function* source() {
      yield Buffer.from('{"data":"');
      const chunk = Buffer.alloc(1024 * 1024, "x");
      for (let i = 0; i < 110; i++) yield chunk;
      yield Buffer.from('","type":"end"}\\n');
    }
    const rows = await Array.fromAsync(transcript(source(), {type: true}));
    if (rows.length !== 1 || rows[0]?.type !== "end") process.exit(2);
    console.log(process.resourceUsage().maxRSS - before);
  `;
  const child = Bun.spawn([process.execPath, "-e", code], {
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "inherit",
  });
  const increase = Number(await new Response(child.stdout).text());
  expect(await child.exited).toBe(0);
  expect(increase).toBeLessThan(96 * 1024);
});
