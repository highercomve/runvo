import { expect, test } from "bun:test";
import { type SkillFile, skillFile } from "../types";
import { MAX_SKILL_FILE_BYTES, readSkill } from ".";

const main = (name = "review-2", description = "Review a patch", more = "", body = "") => ({
  path: "SKILL.md",
  text: `---\nname: ${name}\ndescription: ${description}\n${more}---\n${body}`,
});

const file = (path: string, text = "Notes") => ({ path, text });

test("a skill keeps the root instructions and nested UTF-8 files", () => {
  expect(readSkill([file("notes/例.md", "é😀"), main()])).toEqual({
    ok: true,
    value: {
      name: "review-2",
      description: "Review a patch",
      files: [main(), file("notes/例.md", "é😀")],
    },
  });
});

test("a published skill may name its license", () => {
  expect(readSkill([main("review", "Review", "license: Apache-2.0\n")])).toMatchObject({
    ok: true,
  });
});

test("exclamation marks before ordinary Markdown code are accepted", () => {
  const skill = main(
    "review",
    "Done! `npm test` must pass",
    "",
    "Be careful!\n\n```sh\nnpm test\n```",
  );
  expect(readSkill([skill])).toMatchObject({ ok: true });
});

test("the upload payload accepts file text and no link metadata", () => {
  expect(skillFile.safeParse({ path: "link.md", target: "outside.md" }).success).toBe(false);
  expect(skillFile.safeParse({ path: "link.md", text: "", target: "outside.md" }).success).toBe(
    false,
  );
});

test.each<[string, SkillFile[], string]>([
  ["missing main file", [file("README.md")], "root"],
  ["missing front matter", [file("SKILL.md")], "front matter"],
  ["unclosed front matter", [file("SKILL.md", "---\nname: review")], "front matter"],
  ["invalid YAML", [main("this", "[")], "YAML map"],
  ["capitalized name", [main("Review")], "lowercase"],
  ["name too long", [main("r".repeat(65))], "64"],
  ["missing description", [file("SKILL.md", "---\nname: review\n---\n")], "description"],
  ["description too long", [main("review", "é".repeat(1025))], "1024"],
  ["non-text description", [main("review", "{}")], "must be text"],
  [
    "tool permissions",
    [main("review", "Review", "allowed-tools: Bash\n")],
    "only name, description and license",
  ],
  ["hooks", [main("review", "Review", "hooks: {}\n")], "only name, description and license"],
  [
    "unknown execution field",
    [main("review", "Review", "shell: sh\n")],
    "only name, description and license",
  ],
  [
    "inline command",
    [main("review", "Review", "", "Before: !`printf sample`")],
    "cannot run commands",
  ],
  [
    "fenced command",
    [main("review", "Review", "", "```!\nprintf sample\n```")],
    "cannot run commands",
  ],
  ["decoded command", [main("review", '"!\\x60command\\x60"')], "cannot run commands"],
  ["parent path", [main(), file("notes/../other")], "plain relative"],
  ["absolute path", [main(), file("/other")], "plain relative"],
  ["absolute Windows path", [main(), file("C:\\other")], "plain relative"],
  ["hidden file", [main(), file("notes/.hidden")], "plain relative"],
  ["hidden directory", [main(), file(".hidden/notes")], "plain relative"],
  ["case collisions", [main(), file("Notes/a.md"), file("notes/b.md")], "ignoring case"],
  ["duplicate file", [main(), file("SKILL.md")], "ignoring case"],
  ["file and directory collision", [main(), file("docs"), file("docs/a")], "ignoring case"],
  ["nested skill", [main(), file("other/skill.md")], "only one SKILL.md"],
  ["CLI metadata", [main(), file("agents/openai.yaml")], "CLI settings"],
  ["binary file", [main(), file("notes", "\0")], "UTF-8 text"],
  ["unpaired surrogate", [main(), file("notes", "\uD800")], "UTF-8 text"],
  [
    "too many files",
    [main(), ...Array.from({ length: 50 }, (_, i) => file(String(i)))],
    "at most 50",
  ],
  [
    "too large a file in bytes",
    [main(), file("notes", "é".repeat(MAX_SKILL_FILE_BYTES / 2 + 1))],
    "200 KB",
  ],
  [
    "too much total text",
    [
      main(),
      ...Array.from({ length: 6 }, (_, i) => file(String(i), "a".repeat(MAX_SKILL_FILE_BYTES))),
    ],
    "1 MB",
  ],
])("refuses %s", (_label, files, words) => {
  expect(readSkill(files)).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining(words) }],
  });
});
