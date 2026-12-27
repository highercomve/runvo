// `bun tests/laws/run.ts <report>`: the law tests, with a report as lawgate reads it (one case for each test, no nesting).
const [report = ""] = process.argv.slice(2);
const raw = `${report}.bun`;
const job = Bun.spawn(["bun", "test", "tests/laws", "--reporter=junit", `--reporter-outfile=${raw}`], { stdout: "inherit", stderr: "inherit" });
const code = await job.exited;
const cases = [...(await Bun.file(raw).text()).matchAll(/<testcase [^>]*?(?:\/>|>[\s\S]*?<\/testcase>)/g)].map(([text]) => text.replace(/ classname="[^"]*"/, ' classname="laws"'));
await Bun.file(raw).delete();
const count = (tag: string) => cases.filter((text) => text.includes(`<${tag}`)).length;
await Bun.write(report, `<testsuite name="laws" tests="${cases.length}" failures="${count("failure")}" errors="0" skipped="${count("skipped")}">\n${cases.join("\n")}\n</testsuite>\n`);
process.exit(code ? 1 : 0);

export {};
