import type { z } from "zod";

type Issue = z.core.$ZodIssue;

const KINDS: Record<string, string> = {
  string: "text",
  number: "a number",
  int: "a whole number",
  boolean: "true or false",
  array: "a list",
  object: "a group of fields",
  record: "a group of fields",
};

function textOf(issue: Issue, field: string): string {
  if (issue.code === "unrecognized_keys" && issue.keys.includes("reuse"))
    return "Only script steps can use reuse.";
  if (issue.code === "unrecognized_keys")
    return `Unknown field${issue.keys.length > 1 ? "s" : ""}: ${issue.keys.join(", ")}`;
  if (issue.code === "invalid_union")
    return field === "type"
      ? '"type" must be script, agent or approval'
      : `"${field}" has a value that isn't allowed here`;
  if (issue.code !== "invalid_type" || !KINDS[issue.expected]) return issue.message;
  return issue.message.endsWith("received undefined")
    ? `"${field}" is missing`
    : `"${field}" must be ${KINDS[issue.expected]}`;
}

/**
 * What is wrong, in words, and where. An item of `steps` is a step or a parallel group: the
 * problems are those of the one that was meant.
 */
export function explain(
  issues: readonly Issue[],
  above: PropertyKey[] = [],
): { text: string; path: PropertyKey[] }[] {
  return issues.flatMap((issue) => {
    const path = [...above, ...issue.path];
    if (issue.code === "invalid_union" && issue.path.length === 2 && issue.path[0] === "steps") {
      const [step = [], group = []] = issue.errors;
      return explain(
        group.some(({ path: [first, second] }) => first === "parallel" && second === undefined)
          ? step
          : group,
        path,
      );
    }
    if (issue.code === "invalid_union" && path.at(-1) === "pick_from") {
      const messages = issue.errors.find((branch) =>
        branch.some((detail) => detail.code !== "invalid_type" || detail.path.length > 0),
      );
      if (messages) return explain(messages, path);
      return [{ text: "Use a model list name or a list of model levels.", path }];
    }
    return [
      {
        text: textOf(issue, String(path.findLast((part) => typeof part === "string") ?? "")),
        path,
      },
    ];
  });
}
