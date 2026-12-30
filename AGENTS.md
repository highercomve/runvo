# Rules for everybody who writes code here

Runvo runs pipelines of scripts and AI agents in Docker. The plan is in `plan/`: PLAN.md (what),
CONTRACTS.md (technical rules), TESTS.md (crash tests), LAYERS.md (packages). A checked model in
`plan/model/` wins over any text.

## Commands

- `bun install`, then `bun run check` (types, lint, layers) and `bun test <folder>`. `bun run fix`
  formats. The tests need Bun 1.5; run the browser tests with `bun run test:web`, which keeps
  Docker's network changes away from them.

## Code

- TypeScript, strict. No `any`, no `!`, no casts to silence an error. Biome formats.
- Imports go only where `plan/interfaces/layers.ts` allows. `core`, `api`, `client` and `screens`
  must work without browser, Bun and Node.
- Data types and interfaces live in `packages/*/src/types` or `interfaces.ts`. They are shared:
  change one only if your task says so.
- `notBuilt(...)` marks a part that somebody else builds. Replace only your own, and keep the
  exported names.
- Expected problems are a `Result` with words a person understands; exceptions are for bugs and
  broken connections.
- Time and ids come from `Clock` or `Given`, never from `Date.now()` or `crypto` inside `core` and
  `services`.
- Nothing slow inside a transaction. What must happen afterwards is a job, saved in the same
  transaction.
- Call `reached("...")` (core/types/points.ts) at the places named there, so that crash tests can
  stop the program exactly at that point.
- As little code as the task needs: no options, wrappers or files "for later". Short functions,
  plain names, a comment only where the reason isn't visible.
- Texts for people: short, plain English. A `lost` step is called "unclear".
- No secret, token or cookie in a log, an error or a test.

## Laws

- `LAWS.md` holds the rules that only the owner changes. Read it before you start. `bun run laws`
  (needs Go) checks them: each law must hold, and a broken case of each must be noticed. The lead
  runs it before every commit.
- Never edit `LAWS.md`, `LAWS.lock`, `lawgate.json`, `tests/laws` or `plan/model` to make your
  change pass. If a law stands in your way, stop and say so.

## Tests

- `bun:test`, beside the code. Test what a user or another part can see, not the inside. Fakes are
  in `@runvo/fakes`; a missing ability of a fake is reported, not built around.
- A test that can't fail is worse than none: see it fail once.
- Tests make their folders under the system's temporary folder and remove them. Containers, networks
  and volumes carry a label of the test and are removed too.

## Git

- The landing page is `site/`. Publish it with
  `git push -f origin $(git subtree split --prefix site):refs/heads/gh-pages`.
- Tags are only for versions (`v1.2.0`). Pipelines keep their notes under `refs/runvo/`.
- Commits belong to the owner alone. Never add `Co-Authored-By`, "Generated with" or any other AI
  attribution, in commits, code or texts.
