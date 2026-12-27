# Runvo: layers and modules

Rules and logic are written once and shared by the server, the CLI and every UI. Web, desktop and phone differ only in how they draw.

- The one list of packages, modules and who may use whom: [interfaces/layers.ts](interfaces/layers.ts).
- The interface of every module, as real TypeScript: [core](interfaces/core.ts), [api](interfaces/api.ts), [protocol](interfaces/protocol.ts), [ports](interfaces/ports.ts), [services](interfaces/services.ts), [agents](interfaces/agents.ts), [runner](interfaces/runner.ts), [client](interfaces/client.ts), [screens](interfaces/screens.ts).
- To look at: [layers.html](layers.html), made from these files with `bun interfaces/page.ts`.
- The check: `bun interfaces/check.ts <folder of typescript>`.

These files are the starting point of the code: in M1a they move into `packages/`. An interface may change when its module is built; the layer rules below may not, unless the owner agrees.

## Layers

| Layer | Packages | Used by |
|---|---|---|
| Apps | `apps/web`, `apps/cli`; later `apps/desktop`, `apps/mobile` | People |
| Screens without drawing | `packages/screens` | Web, desktop, phone |
| Client library | `packages/client` | Screens, CLI |
| Contracts | `packages/api` (client and server), `packages/protocol` (server, runner, shim) | Both sides |
| Shared library | `packages/core` | Everyone |
| Server: what it does | `packages/services` | `apps/server` |
| Server: what it needs | `packages/ports`, interfaces only | Services and connections |
| Server: connections to the outside | `packages/db`, `backend`, `connectors`, `agents` | `apps/server`; `agents` also in `apps/shim` |
| Programs that run steps | `apps/server`, `packages/runner` (started as `apps/runner`), `apps/shim`, `apps/proxy` | |

## Rules

1. **Imports go down only**, and only to the packages named in `layers.ts`. A test reads the real imports and fails the build. No client package can reach `protocol`, `ports`, `services` or anything below them, not even through others.
2. **`core`, `api`, `client` and `screens` work anywhere.** They are compiled without browser, Bun and Node types, so using `window`, `fetch` or a file there is an error. What differs per device comes in through `Platform` (requests, storage, time) and `Device` (links, files, push).
3. **`core` only calculates.** Time and new ids are given to it. So the models' moves can be replayed against `RunRules`, `AgentRules`, `QueueRules` and `KnowledgeRules` without a database.
4. **One list of operations** (`Action` in `core`, `Operations` in `api`). An operation without a description, a service that answers it, or a line in the access table doesn't compile. Pages, CLI, bots and the main agent's control tools all use this list and all pass the `Door`.
5. **Only `services` decides, only one service writes a table.** The engine (`Runs`) is the only writer of runs, attempts and executions. A database transaction can't wait for anything: Docker, network and CLIs are called afterwards, by saved jobs.
6. **Services never know who answers.** They use `ports`; `apps/server` puts the real parts in, tests put fakes in.
7. **Buttons come from `core`.** `RunRules.buttons` says what is possible now and what would run again. No app works that out for itself. The server decides again when the button arrives and refuses one from an outdated page (`basis`).
8. **`screens` has no React.** A screen is a state, a "changed" signal and actions. One small hook connects it to React and React Native.
9. **A new package needs a second user or a hard border** (another program, another machine, the Docker socket). Otherwise it is a folder in an existing one.

## Decisions

- **Own small contract instead of Hono's typed client.** Hono's client takes its types from the server's code, so every app would depend on the server. Hono stays as the web layer in `apps/server`. Requests are `POST /api/<action>`, live news one stream per client.
- **TanStack Query** is used through its core without React, inside `client` for `Views`. TanStack Router stays in `apps/web`.
- **Older apps.** Web comes with the server and always fits. CLI, desktop and phone can be older, so `system.status` gives an API number, and a client that doesn't fit says "update needed" instead of guessing.
- **The CLI comes in M1b** and proves early that the library really is shared: list, check and save pipelines, start, watch, stop, resume, restart. It signs in with a key made in the app, limited to *read* or *read and run* and to chosen projects, and revocable. **It can't answer permissions or approvals, change secrets or make keys**, since any program on the computer, also an agent, could use it. It reaches the app at its private address only.
- **Desktop** will be a window around the web pages, with system notifications. **Phone:** the web app can already be installed; React Native comes only if that isn't enough. Neither has a milestone yet. A phone app also needs its own sign-in and push, designed then.
- Not shared on purpose: the drawing itself. Web and desktop share it because desktop shows the web pages; a phone app draws its own.
