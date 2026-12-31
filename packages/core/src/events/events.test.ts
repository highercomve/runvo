import { describe, expect, test } from "bun:test";
import { footerLine } from "../pipeline/footer";
import { trustRules } from "../trust";
import type {
  AuthorAnswer,
  EventProvider,
  EventText,
  OriginAnswers,
  WebhookEvent,
} from "../types/events";
import { inputsOf, matches, originOf, postingRules, readEvent, startKeysOf } from "./index";

const commit = "a".repeat(40);
const created = "2026-03-01T13:00:00Z";
const updated = "2026-03-02T13:00:00Z";
const repo = "https://forge.example/imaginary/clockwork";

const gh = (hook: string, delivery = "g-17") => ({
  "X-GitHub-Event": hook,
  "X-GitHub-Delivery": delivery,
});

const gl = (hook: string, delivery = "l-17") => ({
  "X-Gitlab-Event": hook,
  "Webhook-Id": delivery,
});

// GitHub Docs, Webhook events and payloads
const ghUser = { id: 11, login: "invented-otter", type: "User" };
const ghBase = { repository: { id: 73, html_url: repo }, sender: ghUser };

const ghIssue = {
  id: 199,
  number: 3,
  html_url: `${repo}/issues/3`,
  title: "Wind the clock",
  body: "A small change",
  user: ghUser,
  updated_at: updated,
  labels: [{ name: "clocks" }],
};

const ghPR = {
  ...ghIssue,
  id: 222,
  html_url: `${repo}/pull/3`,
  head: { ref: "fix/clock", sha: commit, repo: { id: 73 } },
};

const ghComment = { id: 999, body: "/review please", user: ghUser, updated_at: updated };

const ghReview = {
  id: 333,
  body: "Looks sound",
  user: ghUser,
  submitted_at: updated,
  commit_id: commit,
};

// GitLab Docs, Webhook events
const glUser = { id: 11, username: "invented-otter" };
const glBase = { project: { id: 73, web_url: repo }, user: glUser };

const glIssue = {
  id: 199,
  iid: 3,
  url: `${repo}/-/issues/3`,
  title: "Wind the clock",
  description: "A small change",
  author_id: 11,
  last_edited_at: null,
  last_edited_by_id: null,
  updated_at: updated,
  labels: [{ id: 2, title: "clocks" }],
};

const glMR = {
  ...glIssue,
  id: 222,
  url: `${repo}/-/merge_requests/3`,
  source_branch: "fix/clock",
  source_project_id: 73,
  last_commit: { id: commit },
};

const glNote = {
  id: 999,
  action: "create",
  note: "/review please",
  author_id: 11,
  noteable_type: "MergeRequest",
  updated_at: updated,
};

const glIssueNote = {
  ...glBase,
  object_kind: "note",
  issue: { ...glIssue, url: undefined },
  object_attributes: {
    ...glNote,
    noteable_type: "Issue",
    action: "update",
    url: `${glIssue.url}#note_999`,
  },
};

const glChange = {
  previous: glIssue.labels,
  current: [...glIssue.labels, { id: 3, title: "urgent" }],
};

function eventOf(provider: EventProvider, headers: Record<string, unknown>, payload: unknown) {
  const read = readEvent(provider, headers, payload);
  if (!read.ok) throw new Error(read.problems[0]?.text);
  if (read.value.is !== "event") throw new Error(read.value.because);
  return read.value.event;
}

const fixtures = [
  [
    "github",
    gh("push"),
    { ...ghBase, ref: "refs/heads/fix/clock", after: commit },
    "push",
    "pushed",
  ],
  [
    "github",
    gh("pull_request"),
    { ...ghBase, action: "opened", pull_request: ghPR },
    "pr",
    "opened",
  ],
  [
    "github",
    gh("pull_request"),
    { ...ghBase, action: "synchronize", pull_request: ghPR },
    "pr",
    "updated",
  ],
  [
    "github",
    gh("pull_request"),
    { ...ghBase, action: "closed", pull_request: ghPR },
    "pr",
    "closed",
  ],
  [
    "github",
    gh("issue_comment"),
    {
      ...ghBase,
      action: "created",
      issue: { ...ghIssue, pull_request: { html_url: ghPR.html_url } },
      comment: ghComment,
    },
    "comment",
    "created",
  ],
  [
    "github",
    gh("issue_comment"),
    { ...ghBase, action: "edited", issue: ghIssue, comment: ghComment },
    "comment",
    "edited",
  ],
  [
    "github",
    gh("pull_request_review_comment"),
    { ...ghBase, action: "created", pull_request: ghPR, comment: ghComment },
    "comment",
    "created",
  ],
  [
    "github",
    gh("pull_request_review"),
    { ...ghBase, action: "submitted", pull_request: ghPR, review: ghReview },
    "review",
    "submitted",
  ],
  ["github", gh("issues"), { ...ghBase, action: "opened", issue: ghIssue }, "issue", "opened"],
  [
    "github",
    gh("issues"),
    { ...ghBase, action: "edited", issue: ghIssue, changes: { body: { from: null } } },
    "issue",
    "edited",
  ],
  [
    "github",
    gh("pull_request"),
    { ...ghBase, action: "labeled", pull_request: ghPR, label: { name: "urgent" } },
    "label",
    "added",
  ],
  [
    "github",
    gh("issues"),
    { ...ghBase, action: "labeled", issue: ghIssue, label: { name: "urgent" } },
    "label",
    "added",
  ],
  [
    "gitlab",
    gl("Push Hook"),
    {
      ...glBase,
      object_kind: "push",
      ref: "refs/heads/fix/clock",
      after: commit,
      user_id: 11,
      user_username: glUser.username,
    },
    "push",
    "pushed",
  ],
  [
    "gitlab",
    gl("Merge Request Hook"),
    { ...glBase, object_kind: "merge_request", object_attributes: { ...glMR, action: "open" } },
    "pr",
    "opened",
  ],
  [
    "gitlab",
    gl("Merge Request Hook"),
    {
      ...glBase,
      object_kind: "merge_request",
      object_attributes: { ...glMR, action: "update", oldrev: "b".repeat(40) },
    },
    "pr",
    "updated",
  ],
  [
    "gitlab",
    gl("Merge Request Hook"),
    { ...glBase, object_kind: "merge_request", object_attributes: { ...glMR, action: "merge" } },
    "pr",
    "closed",
  ],
  [
    "gitlab",
    gl("Note Hook"),
    { ...glBase, object_kind: "note", merge_request: glMR, object_attributes: glNote },
    "comment",
    "created",
  ],
  ["gitlab", gl("Note Hook"), glIssueNote, "comment", "edited"],
  [
    "gitlab",
    gl("Merge Request Hook"),
    {
      ...glBase,
      object_kind: "merge_request",
      object_attributes: { ...glMR, action: "approval", actioned_at: updated },
    },
    "review",
    "approved",
  ],
  [
    "gitlab",
    gl("Issue Hook"),
    { ...glBase, object_kind: "issue", object_attributes: { ...glIssue, action: "open" } },
    "issue",
    "opened",
  ],
  [
    "gitlab",
    gl("Issue Hook"),
    {
      ...glBase,
      object_kind: "issue",
      object_attributes: { ...glIssue, action: "update" },
      changes: { description: { previous: null, current: glIssue.description } },
    },
    "issue",
    "edited",
  ],
  [
    "gitlab",
    gl("Issue Hook"),
    {
      ...glBase,
      object_kind: "issue",
      object_attributes: { ...glIssue, action: "update" },
      changes: { labels: glChange },
    },
    "label",
    "added",
  ],
  [
    "gitlab",
    gl("Merge Request Hook"),
    {
      ...glBase,
      object_kind: "merge_request",
      object_attributes: { ...glMR, action: "update" },
      changes: { labels: glChange },
    },
    "label",
    "added",
  ],
] as const;

const pr = eventOf("github", gh("pull_request"), {
  ...ghBase,
  action: "opened",
  pull_request: ghPR,
});

const comment = eventOf("gitlab", gl("Note Hook"), {
  ...glBase,
  object_kind: "note",
  merge_request: glMR,
  object_attributes: glNote,
});

describe("readEvent", () => {
  for (const [provider, headers, body, kind, action] of fixtures) {
    test(`${provider} ${Object.values(headers)[0]} ${action} ${"issue" in body ? "with issue" : ""}`, () => {
      const event = eventOf(provider, headers, { ...body, extra: { anything: true } });
      expect(event).toMatchObject({
        provider,
        kind,
        action,
        repository: { id: 73, url: repo },
        sender: { id: 11, login: ghUser.login },
      });
      expect(event).toEqual(eventOf(provider, headers, body));
      if (kind === "push") expect(event).toMatchObject({ branch: "fix/clock", commit });
      else expect(event.subject?.number).toBe(3);
      if (kind === "comment") {
        expect(event.commit).toBeUndefined();
        expect(event.texts.at(-1)).toMatchObject({
          name: "comment",
          value: "/review please",
          authorId: 11,
        });
      }
      if (kind === "label") {
        expect(event.labels).toEqual(["urgent"]);
        expect(event.ownTexts).toEqual([]);
      }
    });
  }

  test("rejects missing and malformed fields, and ignores unsupported activity", () => {
    const body = { ...ghBase, action: "opened", pull_request: ghPR };
    for (const broken of [
      null,
      [],
      "not a JSON object",
      { ...body, sender: { ...ghUser, id: "11" } },
      { ...body, repository: { id: 2 ** 53, html_url: repo } },
      { ...body, pull_request: { ...ghPR, title: 9 } },
      { ...body, pull_request: { ...ghPR, head: { ...ghPR.head, sha: "main" } } },
      { ...body, pull_request: { ...ghPR, html_url: "https://name@forge.example/project" } },
    ])
      expect(readEvent("github", gh("pull_request"), broken)).toMatchObject({
        ok: false,
        problems: [{ code: "invalid" }],
      });
    expect(
      readEvent("github", { ...gh("pull_request"), "x-github-delivery": "other" }, body),
    ).toMatchObject({ ok: false, problems: [{ code: "invalid" }] });
    expect(readEvent("github", { "X-GitHub-Event": "pull_request" }, body)).toMatchObject({
      ok: false,
      problems: [{ code: "invalid" }],
    });
    expect(
      readEvent("github", gh("push"), { ...ghBase, ref: "refs/tags/v1", after: commit }),
    ).toMatchObject({ ok: true, value: { is: "ignored" } });
    expect(
      readEvent("github", gh("push"), { ...ghBase, ref: "refs/heads/main", after: "0".repeat(40) }),
    ).toMatchObject({ ok: true, value: { is: "ignored" } });
    expect(
      readEvent("github", gh("issue_comment"), { ...ghBase, action: "deleted" }),
    ).toMatchObject({ ok: true, value: { is: "ignored" } });
    expect(
      readEvent("gitlab", gl("Issue Hook"), {
        ...glBase,
        object_kind: "issue",
        object_attributes: { ...glIssue, action: "update" },
        changes: { labels: { previous: glChange.current, current: glChange.previous } },
      }),
    ).toMatchObject({ ok: true, value: { is: "ignored" } });
  });

  test("reads GitLab's stable delivery header and fallback", () => {
    const body = { ...glBase, object_kind: "note", merge_request: glMR, object_attributes: glNote };
    expect(
      eventOf("gitlab", { ...gl("Note Hook"), "Idempotency-Key": "l-17" }, body).deliveryId,
    ).toBe("l-17");
    expect(
      readEvent("gitlab", { ...gl("Note Hook"), "Idempotency-Key": "different" }, body),
    ).toMatchObject({ ok: false, problems: [{ code: "invalid" }] });
    expect(
      eventOf("gitlab", { "x-gitlab-event": "Note Hook", "idempotency-key": "older" }, body)
        .deliveryId,
    ).toBe("older");
  });
});

test("both start keys are deterministic across deliveries and field order", () => {
  for (const [provider, headers, body] of fixtures) {
    const event = eventOf(provider, headers, body);
    const keys = startKeysOf("trigger-1", event);
    const backwards = Object.fromEntries(Object.entries(body).reverse());
    for (let n = 0; n < 20; n++) {
      const same = eventOf(provider, headers, { ...backwards, noise: n });
      expect(startKeysOf("trigger-1", same)).toEqual(keys);
    }
    const found = startKeysOf("trigger-1", { ...event, deliveryId: "found" });
    expect(found.delivery).not.toBe(keys.delivery);
    expect(found.objectVersion).toBeDefined();
    expect(found.objectVersion).toBe(keys.objectVersion);
    expect(startKeysOf("trigger-2", event).objectVersion).not.toBe(keys.objectVersion);
    if (event.kind === "push")
      expect(startKeysOf("trigger-1", { ...event, commit: "b".repeat(40) }).objectVersion).not.toBe(
        keys.objectVersion,
      );
    else if (!["opened", "created", "submitted"].includes(event.action)) {
      expect(startKeysOf("trigger-1", { ...event, updatedAt: created }).objectVersion).not.toBe(
        keys.objectVersion,
      );
    }
  }
  const body = { ...ghBase, action: "edited", issue: ghIssue };
  const version = (updated_at: string) =>
    startKeysOf(
      "trigger",
      eventOf("github", gh("issues"), { ...body, issue: { ...ghIssue, updated_at } }),
    );
  expect(version("2026-03-02T14:00:00.000+01:00")).toEqual(version(updated));
  expect(version("2026-03-02T13:00:00.000001Z").objectVersion).not.toBe(
    version(updated).objectVersion,
  );
  expect(version("tomorrow").objectVersion).toBeUndefined();
});

test("filters combine constraints and require the whole command at the start", () => {
  expect(matches({}, comment)).toBe(false);
  expect(matches({ kinds: [] }, comment)).toBe(false);
  expect(
    matches(
      {
        kinds: ["comment"],
        repositories: [73],
        branches: ["f*x/cl*"],
        labels: ["clocks"],
        authors: [11],
        commentBeginsWith: "/review",
      },
      comment,
    ),
  ).toBe(true);
  for (const filter of [
    { branches: ["fix/[clock]"] },
    { authors: [99] },
    { repositories: [22] },
    { labels: ["urgent"] },
    { commentBeginsWith: "/rev" },
    { commentBeginsWith: "please" },
  ]) {
    expect(matches(filter, comment)).toBe(false);
  }
  expect(
    matches(
      { commentBeginsWith: "/review" },
      { ...comment, texts: [{ name: "comment", value: " /review", authorId: 11 }] },
    ),
  ).toBe(false);
});

test("input mappings return only fixed values and record each exact text once", () => {
  const command = { name: "comment", value: "{{ pr.title }}", authorId: 11 } as const;
  const event = {
    ...comment,
    texts: [...comment.texts.filter((item) => item.name !== "comment"), command],
  };
  const result = inputsOf(
    {
      url: "pr.url",
      number: "pr.number",
      title: "pr.title",
      command: "comment.text",
      again: "comment.text",
      wrongTarget: "issue.title",
      missing: "commit",
    },
    event,
  );
  expect(result.values).toEqual({
    url: glMR.url,
    number: 3,
    title: glMR.title,
    command: command.value,
    again: command.value,
  });
  expect(result.texts).toEqual(
    [comment.texts.find((item) => item.name === "title"), command].filter(
      (item) => item !== undefined,
    ),
  );
  expect(inputsOf({ ["__proto__"]: "branch" }, event).values).toHaveProperty(
    "__proto__",
    "fix/clock",
  );
});

const trusted: AuthorAnswer = { id: 11, permission: "write" };

const code = {
  repositoryListed: true,
  sourceRepositoryId: 73,
  checkout: { branchCheck: { commit, onBranch: true } },
};

const trust = (event: WebhookEvent, answers: OriginAnswers) =>
  trustRules.of(originOf(event, answers).origin).trust;

test("origin resolves the PR comment commit and checks the provider's source, not the claimed source", () => {
  expect(originOf(comment, { ...code, authors: [trusted] })).toMatchObject({
    needsCommit: true,
    origin: { code: { onBranch: false } },
  });
  expect(originOf(comment, { ...code, authors: [trusted], resolvedCommit: commit })).toMatchObject({
    needsCommit: false,
    commit,
  });
  expect(trust(comment, { ...code, authors: [trusted], resolvedCommit: commit })).toBe("trusted");
  for (const facts of [
    { ...code, sourceRepositoryId: 74 },
    { ...code, sourceRepositoryId: undefined },
    { ...code, repositoryListed: undefined },
    { ...code, checkout: { branchCheck: { commit: "b".repeat(40), onBranch: true } } },
    { ...code, checkout: undefined },
  ])
    expect(trust(pr, { ...facts, authors: [trusted] })).toBe("untrusted");
  expect(originOf(comment, { checkout: "none" }).needsCommit).toBe(true);
  expect(originOf(comment, { checkout: "none", resolvedCommit: commit }).needsCommit).toBe(false);
});

function orders<T>(items: T[]): T[][] {
  return items.length === 0
    ? [[]]
    : items.flatMap((item, i) =>
        orders(items.filter((_, j) => j !== i)).map((rest) => [item, ...rest]),
      );
}

test("no ordering or missing permission can make a stranger's unmapped text trusted", () => {
  const stranger: EventText = {
    name: "body",
    value: "A stranger's words",
    authorId: 20,
    lastEditorId: 11,
  };
  const facts: AuthorAnswer[] = [
    trusted,
    { id: 20, permission: "read" },
    { id: 20, permission: "unknown" },
    { id: 97, permission: "owner" },
  ];
  for (let subset = 0; subset < 1 << facts.length; subset++) {
    for (const authors of orders(facts.filter((_, i) => subset & (1 << i)))) {
      for (const texts of orders([stranger, ...pr.texts.filter((item) => item.name !== "body")])) {
        expect(trust({ ...pr, texts }, { ...code, authors })).toBe("untrusted");
      }
    }
  }
  expect(
    trust(
      { ...pr, texts: [stranger] },
      {
        ...code,
        authors: [trusted, { id: 20, permission: "write" }, { id: 20, permission: "bot" }],
      },
    ),
  ).toBe("untrusted");
});

test("edited text needs both the author and last editor across every order", () => {
  const facts: AuthorAnswer[] = [
    trusted,
    { id: 20, permission: "listed" },
    { id: 21, permission: "write" },
  ];
  const event = {
    ...pr,
    texts: [{ name: "body", value: "Edited body", authorId: 20, edited: true } as const],
  };
  for (let subset = 0; subset < 1 << facts.length; subset++) {
    for (const authors of orders(facts.filter((_, i) => subset & (1 << i)))) {
      for (const body of [undefined, null, 21]) {
        expect(trust(event, { ...code, authors, lastEditors: { body } })).toBe(
          subset === 7 && body === 21 ? "trusted" : "untrusted",
        );
      }
    }
  }
});

const approved = {
  template: "Runvo ({pipeline}): {run} finished",
  comments: true,
  descriptions: true,
};

const older = { ...approved, template: "From Runvo · step {step} · run {run}" };

const footer = (template = approved.template) =>
  footerLine(template, {
    pipeline: "Clock repair #15",
    step: "check",
    run: "01900000-0000-7000-8000-000000000002",
  });

test("posting uses the first applicable rule with every combination of footer, text and brake", () => {
  for (let flags = 0; flags < 16; flags++) {
    const marked = !!(flags & 1);
    const shared = !!(flags & 2);
    const mapped = !!(flags & 4);
    const braked = !!(flags & 8);
    const body = {
      name: "body",
      value: marked ? `Body\r\n${footer(older.template)}` : "Body",
      authorId: 11,
      lastEditorId: null,
    } as const;
    const event = { ...pr, texts: [body] };
    const rules = postingRules(event, {
      shared: shared ? [11] : [],
      mappedTexts: mapped ? [body] : [],
      footers: [approved, older],
      startsInLastHour: braked ? 6 : 5,
    });
    if (marked) expect(rules.is).toBe("ignore");
    else if (shared && mapped) expect(rules).toMatchObject({ is: "wait", texts: [body] });
    else if (!mapped && braked)
      expect(rules).toMatchObject({
        is: "wait",
        texts: [],
        because: expect.stringContaining("Six runs"),
      });
    else expect(rules).toEqual({ is: "continue", withheld: shared ? [body] : [] });
  }
});

test("only this event's final line counts as a footer, regardless of dates", () => {
  const account = { footers: [approved], ignored: [], shared: [] };
  const decorated = { ...ghIssue, pull_request: { html_url: ghPR.html_url }, body: footer() };
  for (const updated_at of [updated, "tomorrow", "1901-01-01T00:00:00Z"]) {
    for (const [body, expected] of [
      [footer(), "ignore"],
      [`${footer()}\n`, "ignore"],
      [`${footer()}\n\n`, "continue"],
      [`${footer()}\nMore`, "continue"],
      [`prefix ${footer()}`, "continue"],
      ["Runvo", "continue"],
    ] as const) {
      const event = eventOf("github", gh("issue_comment"), {
        ...ghBase,
        action: "created",
        issue: decorated,
        comment: { ...ghComment, body, updated_at },
      });
      expect(postingRules(event, account).is).toBe(expected);
    }
  }
});

test("shared labels always wait, confirmation covers only exact text of this delivery, and bots are ignored", () => {
  const shared = { shared: [11] };
  const confirm = {
    deliveryId: comment.deliveryId,
    provider: comment.provider,
    repositoryId: 73,
    texts: comment.texts,
  };
  expect(
    postingRules({ ...comment, kind: "label", action: "added" }, shared, confirm),
  ).toMatchObject({ is: "wait" });
  expect(postingRules(comment, shared)).toMatchObject({ is: "wait", texts: comment.texts });
  expect(postingRules(comment, shared, confirm)).toMatchObject({ is: "continue" });
  expect(postingRules({ ...comment, deliveryId: "later" }, shared, confirm)).toMatchObject({
    is: "wait",
    texts: comment.texts,
  });
  const changed = { name: "comment", value: "new text", authorId: 11, lastEditorId: null } as const;
  expect(postingRules({ ...comment, texts: [changed] }, shared, confirm)).toMatchObject({
    is: "wait",
    texts: [changed],
  });
  expect(postingRules(comment, { ...shared, ignored: [11] })).toMatchObject({ is: "ignore" });
  expect(
    trust(comment, {
      ...code,
      resolvedCommit: commit,
      posting: { accounts: shared, confirmed: confirm },
    }),
  ).toBe("untrusted");
});

test("only unmapped text by shared accounts alone can be withheld from trust calculation", () => {
  const mixed = {
    name: "body",
    value: "Edited by an outsider",
    authorId: 11,
    lastEditorId: 19,
    edited: true,
  } as const;
  const accounts = { shared: [11], mappedTexts: [], startsInLastHour: 0 };
  const posting = postingRules(pr, accounts);
  expect(posting).toEqual({ is: "continue", withheld: [...pr.texts] });
  expect(originOf(pr, { ...code, authors: [trusted], posting: { accounts } }).origin.text).toEqual(
    [],
  );
  expect(postingRules({ ...pr, texts: [mixed] }, accounts)).toMatchObject({
    is: "wait",
    texts: [mixed],
  });
  expect(postingRules(pr, { ...accounts, startsInLastHour: undefined })).toMatchObject({
    is: "wait",
  });
});

test("the push brake requires a known branch count and still uses normal trust rules", () => {
  const push = eventOf("github", gh("push"), {
    ...ghBase,
    ref: "refs/heads/fix/clock",
    after: commit,
  });
  for (const startsInLastHour of [undefined, -1, 1.5, 6, 7]) {
    expect(postingRules(push, { startsInLastHour }).is).toBe("wait");
  }
  const accounts = { shared: [11], startsInLastHour: 5 };
  expect(postingRules(push, accounts).is).toBe("continue");
  expect(trust(push, { ...code, posting: { accounts } })).toBe("untrusted");
  expect(trust(push, { ...code, authors: [trusted], posting: { accounts } })).toBe("trusted");
});

test("a GitLab label update retains evidence of simultaneous text edits", () => {
  const event = eventOf("gitlab", gl("Issue Hook"), {
    ...glBase,
    object_kind: "issue",
    object_attributes: {
      ...glIssue,
      action: "update",
      last_edited_by_id: 20,
      last_edited_at: "a strange date",
    },
    changes: { labels: glChange, description: { previous: "Old", current: glIssue.description } },
  });
  expect(event.kind).toBe("label");
  expect(event.ownTexts).toEqual([]);
  expect(event.texts.find((item) => item.name === "body")).toMatchObject({
    authorId: 11,
    lastEditorId: 20,
    edited: true,
  });
  expect(trust(event, { checkout: "none", authors: [trusted] })).toBe("untrusted");
  const authors: AuthorAnswer[] = [trusted, { id: 20, permission: "write" }];
  expect(trust(event, { checkout: "none", authors })).toBe("untrusted");
  expect(trust(event, { checkout: "none", authors, lastEditors: { title: null } })).toBe("trusted");
});

test("discussion and diff comment IDs are separate GitHub object namespaces", () => {
  const payload = { ...ghBase, action: "created", comment: ghComment };
  const discussion = eventOf("github", gh("issue_comment"), {
    ...payload,
    issue: { ...ghIssue, pull_request: { html_url: ghPR.html_url } },
  });
  const diff = eventOf("github", gh("pull_request_review_comment"), {
    ...payload,
    pull_request: ghPR,
  });
  expect(startKeysOf("trigger", discussion).objectVersion).not.toBe(
    startKeysOf("trigger", diff).objectVersion,
  );
});

test("a GitLab text edit identifies the editor only for the changed field", () => {
  const update = (field: "title" | "description", editor: number) =>
    eventOf("gitlab", gl("Merge Request Hook"), {
      ...glBase,
      object_kind: "merge_request",
      object_attributes: {
        ...glMR,
        action: "update",
        last_edited_by_id: editor,
        last_edited_at: updated,
      },
      changes: { [field]: { previous: "Old", current: glMR[field] } },
    });
  const first = update("title", 20);
  const later = update("description", 11);
  expect(first.texts[0]?.lastEditorId).toBe(20);
  expect(later.texts.map((item) => item.lastEditorId)).toEqual([undefined, 11]);
  const answers = { ...code, authors: [trusted, { id: 20, permission: "read" } as const] };
  expect(trust(first, answers)).toBe("untrusted");
  expect(trust(later, answers)).toBe("untrusted");
  expect(trust(later, { ...answers, lastEditors: { title: 20 } })).toBe("untrusted");
  expect(
    postingRules(later, { shared: [20], mappedTexts: later.texts, lastEditors: { title: 20 } }),
  ).toMatchObject({ is: "wait", texts: [later.texts[0]] });
});

test("the brake applies to mapped PR updates after confirmation", () => {
  const event = eventOf("gitlab", gl("Merge Request Hook"), {
    ...glBase,
    object_kind: "merge_request",
    object_attributes: { ...glMR, action: "update", oldrev: "b".repeat(40) },
  });
  const confirmed = {
    provider: event.provider,
    repositoryId: event.repository.id,
    deliveryId: event.deliveryId,
    texts: event.texts,
  };
  const accounts = {
    shared: [11],
    mappedTexts: inputsOf({ title: "pr.title" }, event).texts,
    startsInLastHour: 50,
  };
  expect(postingRules(event, accounts)).toMatchObject({ is: "wait", texts: event.texts });
  expect(postingRules(event, accounts, confirmed)).toMatchObject({
    is: "wait",
    texts: [],
    because: expect.stringContaining("Six runs"),
  });
  expect(postingRules(event, { ...accounts, startsInLastHour: 5 }, confirmed).is).toBe("continue");
});

test("GitHub synchronize uses the same exact editor answers for posting and trust", () => {
  const event = eventOf("github", gh("pull_request"), {
    ...ghBase,
    action: "synchronize",
    pull_request: ghPR,
  });
  const accounts = { shared: [20], mappedTexts: [], startsInLastHour: 1 };
  expect(postingRules(event, accounts)).toMatchObject({ is: "wait", texts: event.texts });
  const lastEditors = { title: null, body: 12 };
  expect(postingRules(event, { ...accounts, lastEditors })).toEqual({
    is: "continue",
    withheld: [],
  });
  expect(
    trust(event, {
      ...code,
      authors: [trusted, { id: 12, permission: "write" }],
      lastEditors,
      posting: { accounts },
    }),
  ).toBe("trusted");
  expect(
    postingRules(event, { ...accounts, lastEditors: { ...lastEditors, body: 20 } }),
  ).toMatchObject({ is: "wait", texts: [event.texts[1]] });
});

test("a GitHub discussion comment can use a resolved PR branch, and issue comments need no checkout commit", () => {
  const payload = { ...ghBase, action: "created", comment: ghComment };
  const event = eventOf("github", gh("issue_comment"), {
    ...payload,
    issue: { ...ghIssue, pull_request: { html_url: ghPR.html_url } },
  });
  const filter = { branches: ["fix/*"], commentBeginsWith: "/review" };
  expect(event.needsBranch).toBe(true);
  expect(matches(filter, event)).toBe(false);
  expect(matches(filter, event, "fix/clock")).toBe(true);
  expect(matches(filter, event, "fix/*")).toBe(false);
  expect(inputsOf({ ref: "branch" }, event, "fix/clock").values).toEqual({ ref: "fix/clock" });
  const issue = eventOf("github", gh("issue_comment"), { ...payload, issue: ghIssue });
  expect(issue.needsBranch).toBeUndefined();
  expect(matches(filter, issue, "fix/clock")).toBe(false);
  expect(originOf(issue, { checkout: "none" }).needsCommit).toBe(false);
});

test("the second key distinguishes actions and added labels even within one second", () => {
  const key = (action: string, name = "urgent") =>
    startKeysOf(
      "trigger",
      eventOf("github", gh("pull_request"), {
        ...ghBase,
        action,
        pull_request: ghPR,
        label: { name },
      }),
    ).objectVersion;
  expect(
    new Set([key("labeled"), key("labeled", "ready"), key("synchronize"), key("closed")]).size,
  ).toBe(4);
  const closed = eventOf("github", gh("pull_request"), {
    ...ghBase,
    action: "closed",
    pull_request: ghPR,
  });
  expect(matches({ kinds: ["pr"], actions: ["opened", "updated"] }, closed)).toBe(false);
  expect(matches({ actions: ["closed"] }, closed)).toBe(true);
});

test("GitLab webhook and API versions agree despite differences in timestamp precision", () => {
  const key = (updated_at: string) =>
    startKeysOf(
      "trigger",
      eventOf("gitlab", gl("Merge Request Hook"), {
        ...glBase,
        object_kind: "merge_request",
        object_attributes: { ...glMR, action: "update", updated_at, oldrev: "b".repeat(40) },
      }),
    ).objectVersion;
  expect(key("2026-03-02 13:00:00 UTC")).toBeDefined();
  expect(key("2026-03-02 13:00:00 UTC")).toBe(key("2026-03-02T13:00:00.959Z"));
  expect(key("2026-03-02 13:00:00 UTC")).not.toBe(key("2026-03-02T13:00:01.000Z"));
});

test("GitLab ignores metadata-only MR updates and unsupported work items", () => {
  for (const changes of [
    undefined,
    { labels: { previous: glChange.current, current: glChange.previous } },
    { title: { previous: glMR.title, current: glMR.title } },
  ]) {
    expect(
      readEvent("gitlab", gl("Merge Request Hook"), {
        ...glBase,
        object_kind: "merge_request",
        object_attributes: { ...glMR, action: "update" },
        changes,
      }),
    ).toMatchObject({ ok: true, value: { is: "ignored" } });
  }
  for (const type of ["Task", "Incident"]) {
    expect(
      readEvent("gitlab", gl("Issue Hook"), {
        object_kind: "work_item",
        object_attributes: { type },
      }),
    ).toMatchObject({
      ok: true,
      value: { is: "ignored" },
    });
  }
});

test("review recovery waits for an actual update version", () => {
  const review = (action: string) =>
    eventOf("github", gh("pull_request_review"), {
      ...ghBase,
      action,
      pull_request: ghPR,
      review: ghReview,
    });
  expect(review("submitted").submittedAt).toBe(updated);
  expect(startKeysOf("trigger", review("submitted")).objectVersion).toBeDefined();
  for (const action of ["edited", "dismissed"]) {
    expect(startKeysOf("trigger", review(action))).toMatchObject({ holdRecovery: true });
    expect(
      startKeysOf("trigger", review(action), "2026-03-02T13:00:02Z").objectVersion,
    ).toBeDefined();
  }
  const approval = eventOf("gitlab", gl("Merge Request Hook"), {
    ...glBase,
    object_kind: "merge_request",
    object_attributes: { ...glMR, action: "approval" },
  });
  expect(startKeysOf("trigger", approval)).toMatchObject({ holdRecovery: true });
  expect(startKeysOf("trigger", approval, updated).objectVersion).toBeDefined();
});

test("withheld shared text never counts against trust, while the starter and mapped text still do", () => {
  const event = { ...pr, sender: { id: 12, login: "made-up-colleague" } };
  const colleague = { id: 12, permission: "write" } as const;
  const accounts = { shared: [11], mappedTexts: [], startsInLastHour: 0 };
  expect(postingRules(event, accounts)).toMatchObject({ is: "continue", withheld: event.texts });
  for (const permission of ["read", "bot", "unknown"] as const) {
    expect(
      trust(event, {
        ...code,
        authors: [colleague, { id: 11, permission }],
        posting: { accounts },
      }),
    ).toBe("trusted");
    expect(
      trust(event, { ...code, authors: [{ id: 12, permission }, trusted], posting: { accounts } }),
    ).toBe("untrusted");
  }
  const mapped = { ...accounts, mappedTexts: event.texts };
  expect(trust(event, { ...code, authors: [colleague], posting: { accounts: mapped } })).toBe(
    "untrusted",
  );
  expect(
    originOf(event, { ...code, authors: [colleague, trusted], posting: { accounts: mapped } })
      .origin.text,
  ).toHaveLength(2);
  expect(
    originOf({ ...comment, kind: "push" }, { ...code, authors: [trusted], posting: { accounts } })
      .origin.text,
  ).toHaveLength(comment.texts.length);
});

test("GitLab issue comments can supply the parent URL through the note anchor", () => {
  const event = eventOf("gitlab", gl("Note Hook"), glIssueNote);
  expect(inputsOf({ link: "issue.url" }, event).values).toEqual({ link: glIssue.url });
});

test("repository and subject URLs require a well-formed host and optional port", () => {
  for (const bad of [
    "https://:/repo",
    "https://forge.example:/repo",
    "https://forge.example:65536/repo",
    "https://forge..example/repo",
    "https://[123]/repo",
  ]) {
    const headers = gh("pull_request");
    const body = { ...ghBase, action: "opened", pull_request: ghPR };
    expect(
      readEvent("github", headers, { ...body, repository: { id: 73, html_url: bad } }),
    ).toMatchObject({ ok: false });
    expect(
      readEvent("github", headers, { ...body, pull_request: { ...ghPR, html_url: bad } }),
    ).toMatchObject({ ok: false });
  }
  const local = "http://[2001:db8::1]:8080/imaginary/clockwork";
  expect(
    eventOf("gitlab", gl("Issue Hook"), {
      ...glBase,
      project: { id: 73, web_url: local },
      object_kind: "issue",
      object_attributes: { ...glIssue, url: local + "/-/issues/3", action: "open" },
    }).repository.url,
  ).toBe(local);
});
