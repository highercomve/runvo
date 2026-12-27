# Findings on draft 55, and where each is solved

**M** = solved in a model, **T** = needs a test on a real system, **R** = a plain rule.

| Finding | Kind | State |
|---|---|---|
| Stop just before a success is saved: Resume must not repeat the step | M | Solved in `run.model.ts` |
| Stop of a step that never started | M | Solved in `run.model.ts` |
| Continue anyway on a step the owner has stopped | M | Solved in `run.model.ts`: not offered |
| Resume of a step that never had files: use its saved input | M | Solved in `files.model.ts` |
| Three runs with one key: a newer one replaces the waiting ones | M | Solved in `queue.model.ts`: waiting ones are replaced too, and the newest starts only when the old one has really stopped |
| A step stopped while its start is uncertain: `stopped`, marked "may have run" | M | Solved in `run.model.ts` for the state; the mark is in CONTRACTS 1 |
| A finished script whose log has a gap must still get its result | M | Solved in `files.model.ts`: the result counts, the gap is noted |
| Taking back a publish must choose the next try or the end of the group in the same transaction | M | Solved in `files.model.ts` and `group.model.ts` |
| Whether a script had ended before the stop, its result and the reason for ending are three facts; the engine alone decides which wins | M | Solved in `files.model.ts`: the runner looks once before the signal and notes it |
| Work limit: the mark that allows going on only after every started call is settled | M | Solved in `agent.model.ts`: the pause comes only when no command runs any more; an agent that never pauses is ended and the step is `lost` |
| Setup creates both databases before the installation counts as ready; later a missing one always locks | R | In CONTRACTS (draft 63) |
| A locked app reads and writes nothing in a volume that failed the id check, also not the lock itself | R | In CONTRACTS (draft 63) |
| Files kept for Resume are synced to disk before Resume is offered | T | Rule in `files.model.ts`; test row 80 |
| M1a: checkout of a public repository, started by the owner, without a login | R | In CONTRACTS (draft 63) |
| Docker's log driver and its limits are set for each container | T | Rule in CONTRACTS 8; test with M1a |
| Lines Docker never stored can't be noticed: say "all lines Docker had", never "complete" | R | In CONTRACTS (draft 63) |
| Retention: note the removal first, then delete | R | In CONTRACTS (draft 63) |
| Crash row 36 without restore in M1a | R | In CONTRACTS (draft 63) |
| Knowledge tools (PLAN 5.10): the rules for `search_knowledge` in CONTRACTS 3 and 5 also apply to `read_knowledge` and `ask_history`; the suggesting tools need an id per call, so a repeated call doesn't suggest twice | R | In CONTRACTS (draft 63) |

## Found by the models themselves

| Found | By | Now |
|---|---|---|
| "Continue anyway" didn't need its rule about stopped siblings | `group.model.ts` | Rule removed |
| An old `finish` could end a step with an open question | `agent.model.ts` | `finish` and `checkpoint` name the last turn known; older ones are refused |
| The warning "may already have run" was lost in a second crash | `agent.model.ts` | Stays due until a turn that got it has ended |
| Exit code 0 noted, then a power cut before the files were synced: cut-off files counted as a success | `files.model.ts` | "Ended" and "files safe" are one note; without it `lost` |
| Restart, then Stop, while a result is saved: the next step was forgotten and no button was left | `files.model.ts` | The Stop holds the run; Resume starts the next step |
| After a power cut the next step started a second time by itself | review of draft 63 | `files.model.ts`: it is `lost` |
| A question closed by an ending was forgotten after Resume | review of draft 63 | `agent.model.ts`: the agent is told |
| A step told to stop was tried again when it failed just then | review of draft 63 | `group.model.ts` |
| Leaving out the rule for a crash of the runner wasn't noticed | review of draft 63 | `run.model.ts` has a promise for it |
