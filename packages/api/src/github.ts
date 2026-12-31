import { z } from "zod";

export const githubKinds = ["pr", "push", "issue", "comment", "review", "label"] as const;

export const githubActions = [
  "pushed",
  "opened",
  "reopened",
  "updated",
  "closed",
  "created",
  "edited",
  "submitted",
  "dismissed",
  "approved",
  "unapproved",
  "added",
] as const;

export const githubInputs = [
  "pr.number",
  "pr.url",
  "pr.title",
  "pr.body",
  "issue.number",
  "issue.url",
  "issue.title",
  "issue.body",
  "comment.text",
  "branch",
  "commit",
  "repository.url",
  "repository.id",
  "sender.login",
  "sender.id",
] as const;

const list = <T extends z.ZodType>(item: T) => z.array(item).min(1).max(100).optional();
const number = z.number().int().positive();
const text = z.string().trim().min(1).max(250);

const repositoryFilter = z.strictObject({
  kinds: z.array(z.enum(githubKinds)).min(1).max(githubKinds.length),
  actions: list(z.enum(githubActions)),
  branches: list(text),
  labels: list(text),
  authors: list(number),
  commentBeginsWith: z.string().max(250).regex(/^\S+$/u).optional(),
});

export const githubSettings = z.strictObject({
  name: z.string().trim().min(1).max(100),
  repository: z
    .string()
    .trim()
    .regex(/^[\w-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/)
    .transform((value) => value.toLowerCase()),
  connection: text,
  filter: repositoryFilter.extend({
    sameRepository: z.literal(true).optional(),
    baseBranch: text.optional(),
  }),
  holdAfterMinutes: z.number().int().positive().max(10080).or(z.literal("never")).optional(),
  paths: z.record(text, z.enum(githubInputs)),
});

export const gitlabSettings = githubSettings.extend({
  filter: repositoryFilter,
  repository: z
    .string()
    .trim()
    .max(1000)
    .regex(/^(?:[\w-][\w.-]*\/)+[\w-][\w.-]*$/),
});

export type GitHubSettings = z.infer<typeof githubSettings>;

export function githubSubscriptions({ kinds }: GitHubSettings["filter"]) {
  const has = (...values: (typeof githubKinds)[number][]) =>
    values.some((kind) => kinds.includes(kind));
  return [
    ...(has("issue", "label") ? ["Issues"] : []),
    ...(has("comment") ? ["Issue comments"] : []),
    ...(has("pr", "label") ? ["Pull requests"] : []),
    ...(has("review") ? ["Pull request reviews"] : []),
    ...(has("comment") ? ["Pull request review comments"] : []),
    ...(has("push") ? ["Pushes"] : []),
  ];
}

export function gitlabSubscriptions({ kinds }: GitHubSettings["filter"]) {
  const has = (...values: (typeof githubKinds)[number][]) =>
    values.some((kind) => kinds.includes(kind));
  return [
    ...(has("push") ? ["Push events"] : []),
    ...(has("comment") ? ["Comments", "Confidential comments"] : []),
    ...(has("issue", "label") ? ["Work item events", "Confidential work item events"] : []),
    ...(has("pr", "review", "label") ? ["Merge request events"] : []),
  ];
}
