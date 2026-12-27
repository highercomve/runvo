# Council scores

Each round reviews one draft of [PLAN.md](PLAN.md) and [CONTRACTS.md](CONTRACTS.md). Reviewers don't see this file.

| Reviewer | Focus | Draft 1 | Draft 3 | Draft 4 | Draft 5 | Draft 6 | Draft 7 | Draft 8 | Draft 9 | Draft 10 | Draft 11 | Draft 12 | Draft 13 | Draft 14 | Draft 15 | Draft 16 | Draft 17 | Draft 18 | Draft 19 | Draft 20 | Draft 21 | Draft 22 | Draft 23 | Draft 24 | Draft 25 | Draft 26 | Draft 27 | Draft 28 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Codex GPT-6.2 Sol, medium | Engine, SQLite, Docker | 5 | 6 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 |
| Claude Opus 5.6, medium | Agents, security | 5 | 6.5 | 7 | 7.5 | 7.5 | 7.5 | 7.5 | 7 | 8 | 8 | 7 | 8 | 7.5 | 8 | 7.5 | 8.5 | 8 | 8.5 | 8.5 | 8.5 | 8 | 9 | - | - | - | 8.5 | 8.5 |
| Gemini 4 Neon, medium | Product, triggers, stack | 7 | 7.5 | 8 | 7.5 | 8.5 | 8 | 8.5 | 8.5 | 9 | - | - | 8.5 | 8 | 8.5 | 8.5 | 8.5 | 8.5 | 9.5 | - | 9 | - | 9 | - | - | - | 8.5 | 9 |

The owner ended the council after draft 28 and started M0. The findings on draft 28 are fixed in draft 29, which wasn't scored.

## Additions since draft 29

One round on draft 33, only for the new parts (tools, approvals, conditions, work limit, saved agents, explaining failures, knowledge, company version). The findings are fixed in draft 34, which wasn't scored.

| Reviewer | Draft 33, new parts |
|---|---|
| Codex GPT-6.2 Sol, medium | 7 |
| Claude Opus 5.6, medium | 7 |
| Gemini 4 Neon, medium | 7.5 |

One round on draft 37, the whole plan and M0's results. The findings are fixed in draft 38, which wasn't scored.

| Reviewer | Draft 37, whole plan | New parts |
|---|---|---|
| Codex GPT-6.2 Sol, medium | 7 | 6 |
| Claude Opus 5.6, medium | 7.5 | 6 |
| Gemini 4 Neon, medium | 8 | 6.5 |

Decided differently from a reviewer in this round: the footer wrapper stays (Gemini would cut it) and the one-tap PR stays in M3 (Opus would cut it), because the owner asked for both. The internet cut in the middle of a chat is gone, as Gemini wanted, but strangers' text now needs a separate conversation without internet, instead of no rule at all.

One round on draft 40. Main question: can the app run on a computer or in the cloud, and change its platform later? The findings are fixed in draft 41, which wasn't scored.

| Reviewer | Draft 40, whole plan | Portability |
|---|---|---|
| Codex GPT-6.2 Sol, medium | 7 | 6 |
| Claude Opus 5.6, medium | 8 | 6.5 |
| Gemini 4 Neon, medium | 8 | 7 |

All three confirmed the boundary and the order (one cloud machine, own workers, machines on demand, Kubernetes), and asked for less preparation in v1. Decided differently from a reviewer: opening the app through Funnel stays in v1 (Gemini would drop it), because the owner asked for it; it moved to M3 with its own address. The tap for the owner's comments stays also when only the main agent has the login (Gemini would drop it there), since that agent can write in every project.

## Rounds towards a 9

Asked for by the owner. Judged: can v1 be built from this plan now? 9 = no blocker and no major. Later parts count only as direction.

| Reviewer | Draft 42 | Draft 43 | Draft 44 | Draft 45 | Draft 46 | Draft 47 | Draft 48 | Draft 49 | Draft 50 | Draft 51 | Draft 52 | Draft 53 | Draft 54 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Codex GPT-6.2 Sol, medium | 7 | 5.5 | 6.5 | 6.5 | 7 | 6 | 6 | 6.5 | 6 | 7 (M1a alone: 7) | 7 (M1a alone: 7) | 6 (M1a alone: 6) | 6.5 (M1a alone: 6) |
| Claude Opus 5.6, medium | 8.5 | 7.5 | 8 | **9** | - | - | - | - | - | - | - | - | - |
| Gemini 4 Neon, medium | 7 | 8 | 7 (its blocker, repeated GitHub deliveries, was wrong by GitHub's documentation) | **9** | - | - | - | - | - | - | - | - | - |

## Draft 63: after the models and the shorter rules

| Reviewer | Whole v1 | M1a alone |
|---|---|---|
| Codex GPT-6.2 Sol, medium | 7 | 8 |
| Claude Opus 5.6, medium | 8 | 8 |
| Gemini 4 Neon, medium | 9 | 9 |

No blockers. Five majors, all fixed in draft 64, which wasn't scored: a next step that ran during a power cut started again by itself; a Restart allowed later steps to run again without the owner's knowledge; a question closed by an ending was forgotten after Resume; the log marker on one stream only; test webhooks refused while going live. The last two and part of the third had been lost in the shortening. The checks in the models that couldn't fail are fixed too.

Decided differently from Opus: no second "go on" after a Restart. The button names the later steps that will run again, and a button from an older page is refused.

## Earlier decisions

Decided differently in the round on draft 33: the learner stays in M6 (Gemini would drop it from v1), because the owner asked for it; it now only suggests. The form for adding other tools stays (Gemini would ship only `gh` and `glab`), for the same reason.
