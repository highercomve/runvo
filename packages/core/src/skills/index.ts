import { isMap, isScalar, parseDocument } from "yaml";
import { utf8Length } from "../pipeline/duration";
import { ok, type Result, refuse, type SkillContent, type SkillFile } from "../types";

export const MAX_SKILLS = 50;
export const MAX_SKILL_FILES = 50;
export const MAX_SKILL_FILE_BYTES = 200 * 1024;
export const MAX_SKILL_BYTES = 1024 * 1024;
export const MAX_SKILL_PATH_BYTES = 3500;
export const SKILL_NAME = /^[a-z0-9-]{1,64}$/;

// JSON can carry isolated surrogates and control bytes even though a text upload cannot.
// biome-ignore lint/suspicious/noControlCharactersInRegex: detect non-text bytes in decoded input.
const binary = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uD800-\uDFFF]/u;

/** What gives no rights and runs nothing. */
const FIELDS = ["name", "description", "license"];
const loadCommand = /!`|^[ \t]*`{3,}[ \t]*!/mu;

function headers(text: string): Result<Omit<SkillContent, "files">> {
  if (loadCommand.test(text))
    return refuse("invalid", "A skill cannot run commands while loading.");
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
  if (!opening)
    return refuse("invalid", "SKILL.md must start with front matter between two --- lines.");
  const rest = text.slice(opening[0].length);
  const closing = /(?:^|\n)---[ \t]*(?:\r?\n|$)/.exec(rest);
  if (!closing)
    return refuse("invalid", "SKILL.md must start with front matter between two --- lines.");
  const doc = parseDocument(rest.slice(0, closing.index), { schema: "failsafe" });
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents) || doc.contents.tag)
    return refuse("invalid", "The SKILL.md front matter must be a YAML map.");
  const fields = new Map<string, string>();
  for (const { key, value } of doc.contents.items) {
    if (!isScalar(key) || key.tag || typeof key.value !== "string" || !FIELDS.includes(key.value))
      return refuse(
        "invalid",
        "Skill front matter may contain only name, description and license.",
      );
    if (!isScalar(value) || value.tag || typeof value.value !== "string")
      return refuse("invalid", `The skill ${key.value} must be text.`);
    fields.set(key.value, value.value);
  }
  const name = fields.get("name");
  const description = fields.get("description");
  if (!name || !SKILL_NAME.test(name))
    return refuse(
      "invalid",
      "Use 1 to 64 lowercase letters, digits or hyphens for the skill name.",
    );
  if (!description?.trim() || binary.test(description) || [...description].length > 1024)
    return refuse("invalid", "Give the skill a description of 1 to 1024 characters.");
  if (loadCommand.test(description))
    return refuse("invalid", "A skill cannot run commands while loading.");
  return ok({ name, description });
}

export function readSkill(files: readonly SkillFile[]): Result<SkillContent> {
  if (files.length > MAX_SKILL_FILES)
    return refuse("invalid", "A skill can have at most 50 files.");
  const names = new Map<string, { path: string; file: boolean }>();
  let bytes = 0;
  for (const { path, text } of files) {
    const parts = path.split("/");
    if (
      utf8Length(path) > MAX_SKILL_PATH_BYTES ||
      /[\\:\t\r\n]/u.test(path) ||
      binary.test(path) ||
      parts.some((part) => !part || part.startsWith(".") || utf8Length(part) > 255)
    )
      return refuse(
        "invalid",
        "Use plain relative file paths without hidden names or parent folders.",
      );
    const lower = path.toLowerCase();
    if (lower.endsWith("/skill.md"))
      return refuse("invalid", "A skill can have only one SKILL.md, at the folder root.");
    if (lower === "agents/openai.yaml")
      return refuse("invalid", "A skill cannot include a CLI settings file.");
    let prefix = "";
    for (const [index, part] of parts.entries()) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const key = prefix.toUpperCase().toLowerCase();
      const file = index === parts.length - 1;
      const seen = names.get(key);
      if (seen && (seen.path !== prefix || seen.file || file))
        return refuse(
          "invalid",
          "Skill files and folders must have distinct names, ignoring case.",
        );
      names.set(key, { path: prefix, file });
    }
    if (binary.test(text)) return refuse("invalid", "Skill files must be UTF-8 text.");
    const size = utf8Length(text);
    if (size > MAX_SKILL_FILE_BYTES)
      return refuse("invalid", "Each skill file can be at most 200 KB.");
    bytes += size;
    if (bytes > MAX_SKILL_BYTES)
      return refuse("invalid", "All files in a skill can total at most 1 MB.");
  }
  const main = files.find(({ path }) => path === "SKILL.md");
  if (!main) return refuse("invalid", "Put a SKILL.md file at the root of the skill folder.");
  const parsed = headers(main.text);
  if (!parsed.ok) return parsed;
  return ok({
    ...parsed.value,
    files: [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  });
}
