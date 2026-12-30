# Laws of Runvo

These rules never change without the owner. A law is `agreed` only once the owner has said yes;
until then it is `proposed`. [Lawgate](https://github.com/pantacor/lawgate) checks them with
`bun run laws`: each law must hold, and a broken case of each must be noticed.

## Runs

### never-more-often-than-allowed

A step's program starts once, and again only after your tap or a retry that the pipeline allows.
This holds through crashes, lost replies and late messages.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::never-more-often-than-allowed`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### stop-means-stop

After a Stop nothing new begins until you tap something yourself.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::stop-means-stop`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### nothing-old-starts-after-a-crash

What was prepared before a crash of the runner never starts after it.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::nothing-old-starts-after-a-crash`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### done-means-files-are-safe

A step counts as done only when its files are complete and safely on disk, so the next step never
gets a part of them.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::done-means-files-are-safe`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### unclear-waits-for-you

A step whose end nobody knows is shown as unclear. It never counts as a success, and what may
already have run doesn't run again without your tap.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::unclear-waits-for-you`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### no-log-line-twice-or-lost

Every line of a log is there exactly once, or the gap is shown.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::no-log-line-twice-or-lost`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### next-step-waits-for-the-group

The step after parallel steps starts only when each of them succeeded, was skipped, or may fail;
never after a Stop.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::next-step-waits-for-the-group`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### one-run-for-each-key

Two runs with the same concurrency key never work at the same time.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::one-run-for-each-key`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

## Agents and you

### an-answer-arrives-once

An agent gets each of your answers once, unless you choose to send it again.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::an-answer-arrives-once`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### no-end-with-an-open-question

An agent step never ends well while one of its questions is still open.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::no-end-with-an-open-question`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### an-old-allow-never-counts

Your "Allow" counts only for the request you saw, never for a new one.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::an-old-allow-never-counts`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### the-agent-hears-what-may-have-run

When something you allowed may already have run before a crash, the agent is told before it goes on.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::the-agent-hears-what-may-have-run`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### you-approve-knowledge

No step is given a finding that you haven't approved.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::you-approve-knowledge`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

## Who may do what

### strangers-can-do-nothing

Nobody but the owner can do anything, with any action.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::strangers-can-do-nothing`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

### programs-never-approve

The main agent and the CLI can never answer a permission, an approval or a work limit, never
"continue anyway", and never save a secret or make a key without you.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::programs-never-approve`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27

## Code

### apps-share-one-library

Web, CLI, phone and desktop use the same library, and none of them can reach the server's inside.

- Source: owner decision 2026-12-27
- Enforced by: test `laws::apps-share-one-library`, script `tests/laws/bite.ts`
- Status: agreed 2026-12-27
