// `bun run check`: types, types without browser and Bun for the shared packages, lint, layers. All
// at the same time.
const jobs = {
  types: ["bunx", "tsc", "-p", "tsconfig.json"],
  portable: ["bunx", "tsc", "-p", "tsconfig.portable.json"],
  lint: ["bunx", "biome", "check", "packages", "apps", "deploy", "tests"],
  layers: ["bun", "test", "tests/layers"],
};

const results = await Promise.all(
  Object.entries(jobs).map(async ([name, command]) => {
    const job = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(job.stdout).text(),
      new Response(job.stderr).text(),
      job.exited,
    ]);
    console.log(code ? `${name}: FAILED\n${out}${err}` : `${name}: ok`);
    return code;
  }),
);
process.exit(results.some(Boolean) ? 1 : 0);

export {};
