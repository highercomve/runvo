# What others do with knowledge for AI agents

Researched 2026-12-26. "Read" = I read the project's own page, paper or files. "Excerpt" = only search results or a third party's review. Star counts come from comparison sites and change quickly.

## Closest to what we want

| Project | What it does well | What we take | What we don't |
|---|---|---|---|
| [GitHub Copilot memory](https://blog.github.com/ai-and-ml/github-copilot/building-an-agentic-memory-system-for-github-copilot/) (read) | Each memory names files and lines. The agent checks them before use and stores a corrected one if they no longer fit. In their own A/B test, 90% instead of 83% of the agent's pull requests were merged | Sources with file and commit, checked before use | No approval by a person |
| [Compound engineering plugin](https://github.com/EveryInc/compound-engineering-plugin) (read, MIT) | Plan, work, review, compound. Keeps a lesson only if it would go wrong again without it, and in the cheapest form: a test or lint rule before a text. One lesson at a time, checked against the code | The question "is it worth keeping?", test before text | Files in the repository only, no page |
| [Busabase](https://github.com/busabase/busabase) (read, MIT, 927 stars) | Agents' writes are change requests with a field-by-field difference, a review queue, history and undo; MCP; own app for people | Our Inbox works the same way | A separate workspace with its own database. Its review can be left out by a permission; ours can't for findings from the internet |
| [skillmem](https://github.com/liza-studio/skillmem) (read, Apache-2.0) | Local SQLite with text search, origin on every entry, only the owner can grant trust, unapproved text is marked "data, not instructions" | Same basis; proof that SQLite is enough | Its rule can be bypassed by an agent with a shell; ours is enforced by the server |
| [Agent Beacon](https://github.com/Asymptote-Labs/agent-beacon) (read, MIT) | Capture, evaluate, extract, review and approve, reuse, for more than 20 agents | Confirms the order: approve before reuse | Its page doesn't describe a screen for approving |

## Bigger memory systems

| Project | Idea | For us |
|---|---|---|
| [Graphiti](https://github.com/getzep/graphiti) (read), about 33,000 stars | Facts have a time in which they are true. Old ones are ended, never deleted; every fact leads back to its source | We keep versions and sources. It needs a graph database and an AI for every entry, too heavy here |
| [Basic Memory](https://github.com/basicmachines-co/basic-memory) (excerpt and [review](https://neoneye.github.io/agent-memory-atlas/systems/basic-memory/)), about 4,600 stars, AGPL | Markdown files that people edit; SQLite is only the index | Export as Markdown. The review warns that syncing both ways "is not simple", so only one way |
| [Hindsight](https://neoneye.github.io/agent-memory-atlas/systems/hindsight/) (review), Mem0, Cognee, Letta (excerpts) | Extract facts by AI, combine them, search in several ways | Counting support isn't checking: several entries can share one mistake. No way found there to keep a rejected fact rejected |
| [Devin Knowledge](https://docs.devin.ai/es/product-guides/knowledge) (excerpt) | Every entry has a description of when it applies; suggestions come from chat and are approved or changed. Reported to be replaced by skills | "When it applies" |
| [Agent Memory Atlas](https://neoneye.github.io/agent-memory-atlas/) (partly read) | Reviews many such systems by their code. Its first advice: correcting is harder than finding, so remember rejected values, keep the source before the claim, let people review, test what must **not** be found | We have all four; the last one is in `model/knowledge.test.ts` |

## What studies found

- **A few texts by people help, self-written ones may not.** [SkillsBench](https://arxiv.org/abs/2602.12670) (abstract read): 87 tasks, from 33.9% to 50.5% solved with curated skills; focused ones beat big bundles. An earlier version, by excerpts: skills that models wrote for themselves without feedback were 1.3 points *below* having none, and two or three skills per task were best. Later work with feedback did better.
- **More context costs more.** [Evaluating AGENTS.md](https://arxiv.org/abs/2602.11988) (excerpt): over 20% higher cost, and in its latest version no general benefit; files written by developers did better than generated ones.
- **Never rewrite everything.** [ACE](https://arxiv.org/html/2510.04618) (read): one rewrite shrank a collection from 18,282 to 122 tokens, and accuracy fell from 66.7 to 57.1, below the 63.7 without any. Small entries with an id and counters for "helpful" and "harmful" avoid that. If nobody can say what was right, results can get worse.
- **Rules from accepted review comments work.** [Microsoft paper](https://arxiv.org/pdf/2607.13091) (read in part): 18 rules, no repeat of a mistake with a rule. One team, few cases, no comparison group.
- **False entries are a real attack.** [Study on memory poisoning](https://arxiv.org/html/2601.05504v2) (excerpt): scores for trust alone gave mixed results. [Another](https://arxiv.org/pdf/2606.22030) (excerpt): limit trust by where a text comes from, since confident wording fools checks of the content. So our rule for the internet stays.

## Decision

Build it inside the app with SQLite. No project fits as it is, because our entries must be tied to runs, steps and pull requests, and the server must enforce the approval. Nothing here needs a graph database, a vector database or another service. Searching by meaning can be added later if text search proves too weak.
