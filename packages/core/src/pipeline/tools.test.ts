import { expect, test } from "bun:test";
import { id, toolDefinition } from "../types";
import { maskToolTokens, readToolAccount, resolveTools, toolHosts, toolTokenStream } from "./tools";

const project = id<"project">().parse("01900000-0000-7000-8000-000000000001");
const other = id<"project">().parse("01900000-0000-7000-8000-000000000002");

const work = {
  id: id<"login">().parse("01900000-0000-7000-8000-000000000003"),
  tool: "gh" as const,
  name: "work",
  projects: [project],
  defaults: [project],
};

test("a project can use only its authorized named and default tool logins", () => {
  const expected = { ok: true, value: [{ id: work.id, tool: "gh", name: "work" }] };
  expect(resolveTools(["gh"], project, [work], "test")).toMatchObject(expected);
  expect(resolveTools([{ use: "gh", login: "work" }], project, [work], "test")).toMatchObject(
    expected,
  );
  expect(resolveTools([{ use: "gh", login: "work" }], other, [work], "test")).toMatchObject({
    ok: false,
    problems: [{ code: "not_allowed", at: { step: "test", field: "tools" } }],
  });
  for (const refs of [["unknown"], ["gh", "gh"], [{ use: "gh", login: "absent" }]])
    expect(resolveTools(refs, project, [work], "test")).toMatchObject({
      ok: false,
      problems: [{ at: { step: "test", field: "tools" } }],
    });
  expect(resolveTools(["gh"], other, [work], "test").ok).toBe(false);
});

test("an authentication failure differs from an unavailable GitHub API", () => {
  expect(readToolAccount("42\tjane_acme\n", "", true)).toEqual({
    account: "jane_acme",
    accountId: "42",
  });
  expect(readToolAccount("", "gh: Bad credentials (HTTP 401)", false)).toBe("signed_out");
  for (const status of [407, 408, 429, 502])
    expect(readToolAccount("", `gh: HTTP ${status}`, false)).toBe("retry");
  expect(
    readToolAccount("", "To get started with GitHub CLI, please run:  gh auth login", false),
  ).toBe("signed_out");
  expect(readToolAccount("unexpected output", "", true)).toBe("retry");
  expect(readToolAccount("", "remote error: TLS handshake timeout", false)).toBe("retry");
});

test("GitHub token shapes stay hidden across collected chunks", () => {
  for (const shape of ["gho_", "ghp_", "ghu_", "ghs_", "github_pat_"]) {
    const specimen = shape + "x".repeat(200);
    expect(maskToolTokens(`before ${specimen} after`)).toBe(
      `before ${"*".repeat(specimen.length)} after`,
    );
    const stream = toolTokenStream();
    stream.add(`before ${specimen.slice(0, 3)}`);
    expect(stream.take()).toBeUndefined();
    stream.add(specimen.slice(3, 18));
    stream.add(`${specimen.slice(18)} after`);
    stream.end();
    expect([stream.take(), stream.take(), stream.take()]).toEqual([
      "before ***",
      "*".repeat(15),
      `${"*".repeat(specimen.length - 18)} after`,
    ]);
  }
});

test("masking a large output keeps real line breaks", () => {
  const repeat = 150_000;
  expect(maskToolTokens("gho_a\n".repeat(repeat))).toBe("*****\n".repeat(repeat));
  expect(maskToolTokens("github_pat_\r\nnext line")).toBe("github_pat_\r\nnext line");
  const stream = toolTokenStream();
  stream.add("gho_example", true);
  stream.add("next line");
  expect([stream.take(), stream.take()]).toEqual(["***********", "next line"]);
});

test("GitLab credential shapes keep punctuation hidden when the prefix and body are split", () => {
  for (const prefix of [
    "glpat-",
    "gloas-",
    "gldt-",
    "glrt-",
    "glrtr-",
    "glcbt-",
    "gljsrt-",
    "glptt-",
    "glft-",
    "glimt-",
    "glagent-",
    "glwt-",
    "glsoat-",
    "glffct-",
    "glhcat-",
    "_gitlab_session=",
  ]) {
    const sample = prefix + "x_y-z.123";
    const expected = "*".repeat(sample.length);
    expect(maskToolTokens(`before ${sample} after`)).toBe(`before ${expected} after`);
    const stream = toolTokenStream();
    for (const piece of sample) stream.add(piece);
    stream.add(",ok", true);
    stream.end();
    expect(Array.from({ length: sample.length + 1 }, () => stream.take()).join("")).toBe(
      `${expected},ok`,
    );
  }
});

test("custom tools can be selected without a login and disabled tools are refused", () => {
  const probe = {
    id: "probe",
    image: "example.com/probe:1",
    digest: `example.com/probe@sha256:${"a".repeat(64)}`,
    commands: ["probe"],
    hosts: ["example.com"],
    enabled: true,
  };
  expect(resolveTools(["probe"], project, [], "test", [probe])).toMatchObject({
    ok: true,
    value: [{ tool: "probe", definition: probe }],
  });
  expect(resolveTools([{ use: "probe", login: "work" }], project, [], "test", [probe]).ok).toBe(
    false,
  );
  expect(
    resolveTools(["probe"], project, [], "test", [{ ...probe, enabled: false }]),
  ).toMatchObject({ ok: false, problems: [{ text: 'The tool "probe" is switched off.' }] });
});

test("tool commands are bounded argv and login locations and hosts are restricted", () => {
  const settings = {
    id: "probe",
    image: "example.org/probe:1",
    commands: ["probe"],
    hosts: ["api.example.org:8443"],
    login: {
      command: ["probe", "login", "two words; ${data}"],
      account: ["probe", "whoami"],
      location: { variable: "PROBE_CONFIG_DIR" },
      renews: true,
      hosts: ["login.example.org"],
    },
  };
  const parsed = toolDefinition.parse(settings);
  expect(parsed.login?.command).toEqual(["probe", "login", "two words; ${data}"]);
  const definition = {
    ...parsed,
    digest: `example.org/probe@sha256:${"a".repeat(64)}`,
    enabled: true,
  };
  expect(toolHosts([{ tool: "probe", definition }])).toEqual(settings.hosts);
  expect(toolHosts([{ tool: "probe", definition }], true)).toEqual(settings.login.hosts);
  for (const location of [
    { home: "/etc" },
    { home: ".config/../probe" },
    { home: ".config/git" },
    { home: ".tcshrc" },
    { variable: "PHP_INI_SCAN_DIR" },
    { variable: "CARGO_HOME" },
    { variable: "GRADLE_USER_HOME" },
    { home: ".claude" },
    { home: ".config" },
    ...[
      "PATH",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "HOME",
      "CLAUDE_CONFIG_DIR",
      "XDG_CONFIG_HOME",
      "RUNVO_TOOL_DIR",
    ].map((variable) => ({ variable })),
  ])
    expect(
      toolDefinition.safeParse({ ...settings, login: { ...settings.login, location } }).success,
    ).toBe(false);
  for (const altered of [
    { commands: ["../probe"] },
    { commands: ["probe", "gh"] },
    { commands: ["probe", "glab"] },
    { commands: ["probe", "sh"] },
    { commands: ["other"] },
    { commands: ["probe", "probe"] },
    { hosts: ["127.0.0.1"] },
    { hosts: ["https://api.example.org"] },
    {
      login: { ...settings.login, command: ["probe", ...Array.from({ length: 25 }, () => "arg")] },
    },
    { login: { ...settings.login, command: ["probe", "x".repeat(257)] } },
  ])
    expect(toolDefinition.safeParse({ ...settings, ...altered }).success).toBe(false);
});

test("a custom account command failure can be retried and a built-in login cannot shadow the same CLI's custom login", () => {
  expect(readToolAccount("", "unreachable", false, "github-user")).toBe("retry");
  const definition = {
    id: "github-user",
    image: "registry.example.org/github-user:1",
    digest: `registry.example.org/github-user@sha256:${"a".repeat(64)}`,
    enabled: true,
    commands: ["github-user"],
    hosts: [],
    login: {
      command: ["github-user", "login"] satisfies [string, ...string[]],
      account: ["github-user", "whoami"] satisfies [string, ...string[]],
      location: { home: ".config/gh" },
      renews: false,
      hosts: [],
    },
  };
  const custom = { ...work, tool: definition.id };
  expect(resolveTools(["github-user"], project, [custom], "test", [definition]).ok).toBe(true);
  expect(
    resolveTools(["github-user", "gh"], project, [custom, work], "test", [definition]),
  ).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("separate steps") }],
  });
});
