import { type SetupChoices, type SetupSave, setupPipelines } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { ProjectId } from "@runvo/core";
import {
  type Device,
  openSetup,
  type SetupDestination,
  type SetupScreen,
  type SetupScreenState,
  setupEndingLabels,
  setupLabels,
  setupWork,
  showHiddenChars,
} from "@runvo/screens";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { PageShell, ProblemsList, ProjectName } from "./components";
import { useScreen } from "./useScreen";

const destinationPath: Record<Exclude<SetupDestination, "trusted">, string> = {
  connection: "/connections-and-secrets",
  secret: "/connections-and-secrets",
  login: "/agents/tools",
  models: "/agents",
  notifications: "/notifications",
};

function settingsLink(project: ProjectId, destination: SetupDestination) {
  const path = destination === "trusted" ? `/projects/${project}` : destinationPath[destination];
  const anchors: Partial<Record<SetupDestination, string>> = {
    trusted: "#trusted-repos",
    connection: "#connection-name",
    secret: "#secret-name",
    models: "#model-lists-heading",
  };
  return `${path}?setupProject=${project}${anchors[destination] ?? ""}`;
}

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="grid min-w-0 gap-1 text-sm font-semibold">
      <label htmlFor={id}>{label}</label>
      {children(id)}
    </div>
  );
}

const inputClass = "input w-full min-w-0 min-h-11 font-normal";
const linkClass = "underline font-semibold break-words";

function TextField({
  label,
  value,
  change,
  lines,
}: {
  label: string;
  value?: string;
  change: (value: string) => void;
  lines?: number;
}) {
  return (
    <Field label={label}>
      {(id) =>
        lines ? (
          <textarea
            id={id}
            className={inputClass}
            value={value ?? ""}
            rows={lines}
            onChange={(event) => change(event.target.value)}
            spellCheck={false}
          />
        ) : (
          <input
            id={id}
            className={inputClass}
            value={value ?? ""}
            onChange={(event) => change(event.target.value)}
            spellCheck={false}
          />
        )
      }
    </Field>
  );
}

function Toggle({
  label,
  on,
  change,
  asSwitch,
  disabled,
}: {
  label: string;
  on: boolean;
  change: (on: boolean) => void;
  asSwitch?: boolean;
  disabled?: boolean;
}) {
  return (
    <label className="flex items-center gap-2 min-h-11 text-sm">
      <input
        type="checkbox"
        role={asSwitch ? "switch" : undefined}
        className="w-5 h-5 shrink-0 accent-[var(--brand)]"
        disabled={disabled}
        checked={on}
        onChange={(event) => change(event.target.checked)}
      />
      <span>{label}</span>
    </label>
  );
}

type Ready = SetupScreenState & {
  inventory: Extract<SetupScreenState["inventory"], { is: "ready" }>;
};
type StepProps = { state: Ready; screen: SetupScreen };

function Repository({ state, screen }: StepProps) {
  const {
    choices,
    credentials,
    inventory: {
      value: { options },
    },
  } = state;
  const key = (value: SetupChoices["credentials"]) =>
    value ? `${value.kind}:${value.name ?? ""}` : "";
  const selected = credentials.find((item) => key(item) === key(choices.credentials));
  const previous = !selected && choices.credentials;
  const chosenConnection = options.connections.some(({ name }) => name === choices.connection);
  return (
    <>
      {options.repositories.length > 0 && (
        <Field label="Trusted repositories">
          {(id) => (
            <select
              id={id}
              className={inputClass}
              value={
                options.repositories.includes(choices.repository ?? "") ? choices.repository : ""
              }
              onChange={(event) => screen.edit({ repository: event.target.value })}
            >
              <option value="">Type a repository address</option>
              {options.repositories.map((repo) => (
                <option key={repo} value={repo}>
                  {showHiddenChars(repo)}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      <TextField
        label="Repository address"
        value={choices.repository}
        change={(repository) => screen.edit({ repository })}
      />
      {state.gitLab && (
        <p role="status" className="text-sm">
          GitLab merge requests are not supported by project setup.
        </p>
      )}
      <Field label="GitHub connection">
        {(id) => (
          <select
            id={id}
            className={inputClass}
            value={choices.connection ?? ""}
            onChange={(event) => screen.edit({ connection: event.target.value })}
          >
            <option value="" disabled>
              Choose a connection
            </option>
            {choices.connection && !chosenConnection && (
              <option value={choices.connection} disabled>
                {showHiddenChars(choices.connection)} (unavailable)
              </option>
            )}
            {options.connections.map(({ name, address }) => (
              <option key={name} value={name}>
                {showHiddenChars(name)} ({showHiddenChars(address)})
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field label="Login or secret for writing">
        {(id) => (
          <select
            id={id}
            className={inputClass}
            value={key(choices.credentials)}
            onChange={(event) => {
              const credentialsChoice = credentials.find(
                (item) => key(item) === event.target.value,
              );
              if (credentialsChoice) screen.edit({ credentials: credentialsChoice });
            }}
          >
            <option value="" disabled>
              Choose a writing credential
            </option>
            {previous && (
              <option value={key(previous)} disabled>
                {showHiddenChars(previous.name ?? "Project login")} (unavailable)
              </option>
            )}
            {credentials.map((item) => (
              <option key={key(item)} value={key(item)}>
                {item.kind === "secret" ? "Secret" : "Login"} ·{" "}
                {showHiddenChars(item.name ?? "Project default")}
              </option>
            ))}
          </select>
        )}
      </Field>
      <TextField
        label="Base branch"
        value={choices.baseBranch}
        change={(baseBranch) => screen.edit({ baseBranch })}
      />
      <details>
        <summary className="cursor-pointer text-sm font-semibold py-2">
          GitHub owner account
        </summary>
        <p className="text-sm my-2">
          For an organization’s repository, enter the GitHub user ID of the account that writes for
          it.
        </p>
        <Field label="GitHub owner account ID">
          {(id) => (
            <input
              id={id}
              className={inputClass}
              type="number"
              min={1}
              value={choices.ownerAccountId ?? ""}
              onChange={(event) =>
                screen.edit({
                  ownerAccountId: event.target.value ? event.target.valueAsNumber : null,
                })
              }
            />
          )}
        </Field>
      </details>
    </>
  );
}

function Work({ state: { choices, canStartFix }, screen }: StepProps) {
  const picked = choices.pipelines ?? [];
  return (
    <div className="grid gap-3">
      {setupPipelines.map((role) => (
        <section key={role} className="card p-3 min-w-0">
          <Toggle
            label={setupLabels[role]}
            on={picked.includes(role)}
            change={(on) => screen.togglePipeline(role, on)}
          />
          <p className="text-sm">
            {setupWork[role].detail} {setupWork[role].needs}
          </p>
          {role === "validate" && (
            <>
              <Toggle
                asSwitch
                label="Let agents try the app before a merge"
                on={Boolean(choices.browserTry)}
                disabled={!picked.includes(role)}
                change={(browserTry) => screen.edit({ browserTry })}
              />
              {picked.includes(role) && choices.browserTry && (
                <>
                  <TextField
                    label="Command to start the app"
                    value={choices.browserStart}
                    lines={2}
                    change={(browserStart) => screen.edit({ browserStart })}
                  />
                  <p className="text-xs" style={{ color: "var(--muted)" }}>
                    It runs in Playwright's image, which has Node and npm. Install everything else
                    first, for example: npm ci && npm start
                  </p>
                  <TextField
                    label="App address inside the step"
                    value={choices.browserAddress}
                    change={(browserAddress) => screen.edit({ browserAddress })}
                  />
                </>
              )}
              <Toggle
                asSwitch
                label="Merge by itself when everything is proved"
                on={Boolean(choices.merge)}
                disabled={!picked.includes(role)}
                change={(merge) => screen.edit({ merge })}
              />
              <Toggle
                asSwitch
                label="Start at every new pull request and commit"
                on={Boolean(choices.validationTrigger)}
                disabled={!picked.includes(role)}
                change={(validationTrigger) => screen.edit({ validationTrigger })}
              />
            </>
          )}
          {role === "fix" && (
            <Toggle
              asSwitch
              label="Start by itself after a failed check"
              on={Boolean(choices.fixTrigger)}
              disabled={!canStartFix}
              change={(fixTrigger) => screen.edit({ fixTrigger })}
            />
          )}
        </section>
      ))}
    </div>
  );
}

function CheckList({ field, screen, state }: StepProps & { field: "checks" | "validationChecks" }) {
  const checks = state.choices[field] ?? [];
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-sm font-semibold">
        {field === "checks" ? "Check commands" : "Separate pull request checks"}
      </legend>
      {checks.map((check, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Names are editable and can be blank or repeated while typing.
        <div key={index} className="card min-w-0 p-3 space-y-2">
          <TextField
            label={`Check ${index + 1} name`}
            value={check.name}
            change={(name) => screen.editCheck(field, index, { name })}
          />
          <TextField
            lines={2}
            label={`Check ${index + 1} command`}
            value={check.command}
            change={(command) => screen.editCheck(field, index, { command })}
          />
          <button
            type="button"
            className="btn min-h-11 text-sm"
            aria-label={`Remove check ${index + 1}`}
            onClick={() => screen.editCheck(field, index)}
          >
            Remove
          </button>
        </div>
      ))}
      <button
        type="button"
        className="btn min-h-11 text-sm"
        disabled={!state.canAddCheck[field]}
        onClick={() => screen.addCheck(field)}
      >
        Add a check
      </button>
    </fieldset>
  );
}

function Checks(props: StepProps) {
  const {
    state: { choices, looked, trusted, busy },
    screen,
  } = props;
  return (
    <>
      <button type="button" className="btn min-h-11 text-sm" onClick={() => void screen.look()}>
        {busy === "look"
          ? "Looking…"
          : trusted || !choices.repository
            ? "Look at the repository"
            : "Trust this repository and look"}
      </button>
      <TextField label="Image" value={choices.image} change={(image) => screen.edit({ image })} />
      {looked && !choices.image && (
        <p className="text-sm" role="status">
          Runvo could not tell which image to use.
        </p>
      )}
      <TextField
        lines={3}
        label="Install command"
        value={choices.install}
        change={(install) => screen.edit({ install })}
      />
      {looked && !choices.install && (
        <p className="text-sm" role="status">
          Runvo could not tell how to install dependencies.
        </p>
      )}
      {looked && !choices.checks?.length && (
        <p className="text-sm" role="status">
          Runvo could not find a check command.
        </p>
      )}
      <CheckList {...props} field="checks" />
      {choices.validationChecks && <CheckList {...props} field="validationChecks" />}
      <details>
        <summary className="cursor-pointer font-semibold py-2">More</summary>
        <div className="space-y-3 mt-2">
          <TextField
            lines={4}
            label="Protected paths, one per line"
            value={choices.protectedPaths?.join("\n")}
            change={(value) => screen.edit({ protectedPaths: value.split("\n") })}
          />
          <TextField
            label="Commit name"
            value={choices.commitName}
            change={(commitName) => screen.edit({ commitName })}
          />
          <TextField
            label="Commit email address"
            value={choices.commitEmail}
            change={(commitEmail) => screen.edit({ commitEmail })}
          />
        </div>
      </details>
    </>
  );
}

function Models({ state, screen }: StepProps) {
  const lists = state.inventory.value.options.modelLists;
  return (
    <>
      <Field label="Model list">
        {(id) => (
          <select
            id={id}
            className={inputClass}
            value={lists.includes(state.choices.modelList ?? "") ? state.choices.modelList : ""}
            onChange={(event) => screen.edit({ modelList: event.target.value })}
          >
            <option value="" disabled>
              Choose a model list
            </option>
            {lists.map((name) => (
              <option key={name} value={name}>
                {showHiddenChars(name)}
              </option>
            ))}
          </select>
        )}
      </Field>
      {state.models.length > 0 && (
        <ul className="list-disc pl-5 text-sm space-y-1">
          {state.models.map((model) => (
            <li key={model} className="break-all">
              {showHiddenChars(model)}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function Notices({ state, screen }: StepProps) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {(["telegram", "browser"] as const).map((channel) => (
        <fieldset className="card p-3 min-w-0" key={channel}>
          <legend className="px-1 font-semibold">
            {channel === "telegram" ? "Telegram" : "This browser"}
          </legend>
          {channel === "browser" && state.browserEnabled && (
            <p className="text-sm">Notifications are on for this browser.</p>
          )}
          {state.inventory.value.options.endings.map((ending) => {
            const current = state.choices.notifications?.[channel] ?? [];
            return (
              <Toggle
                key={ending}
                label={setupEndingLabels[ending]}
                on={current.includes(ending)}
                change={(on) => screen.toggleNotice(channel, ending, on)}
              />
            );
          })}
        </fieldset>
      ))}
    </div>
  );
}

function PipelineText({ text, label }: { text: string; label: string }) {
  return (
    <div className="min-w-0 space-y-1">
      <h4 className="text-sm font-semibold">{label}</h4>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The scrollable text needs a keyboard focus target. */}
      <section tabIndex={0} aria-label={label} className="card p-3 text-xs max-h-96 overflow-auto">
        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{showHiddenChars(text)}</pre>
      </section>
    </div>
  );
}

function Texts({ texts }: { texts: SetupSave["pipelines"] }) {
  return setupPipelines.map((part) => {
    const text = texts[part];
    if (!text) return null;
    return (
      <details key={part} className="card min-w-0 p-3">
        <summary className="cursor-pointer font-semibold text-sm min-h-8">
          Show pipeline text <span className="font-normal">· {setupLabels[part]}</span>
        </summary>
        <div className={text.existingYaml ? "grid gap-3 sm:grid-cols-2" : ""}>
          {text.existingYaml && <PipelineText label="Current text" text={text.existingYaml} />}
          <PipelineText
            label={text.existingYaml ? "Proposed text" : "Pipeline text"}
            text={text.yaml}
          />
        </div>
      </details>
    );
  });
}

function Summary({ state, project }: { state: SetupScreenState; project: ProjectId }) {
  const report = state.saved ?? state.preview;
  const hook = state.webhook;
  const validation = state.changes.find(({ part }) => part === "validationTrigger");
  if (!report) return null;
  return (
    <>
      {state.saved && (
        <p role="status" className="font-semibold">
          {state.unchanged ? "Everything is unchanged." : "Setup result"}
        </p>
      )}
      <ul className="card divide-y divide-[var(--line)] p-3 text-sm">
        {state.changes.map(({ part, label, statusText, reason, pipeline, trigger }) => {
          const anchor = trigger ? `#trigger-${trigger}` : "";
          const link =
            state.saved &&
            pipeline &&
            (!["validationTrigger", "fixTrigger"].includes(part) || trigger);
          return (
            <li key={part} className="py-2 break-words">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                {link ? (
                  <a
                    className={linkClass}
                    href={`/projects/${project}/pipelines/${pipeline}${anchor}`}
                  >
                    {label}
                  </a>
                ) : (
                  <strong>{label}</strong>
                )}
                <span>{statusText}</span>
              </div>
              {reason && <p>{showHiddenChars(reason)}</p>}
            </li>
          );
        })}
      </ul>
      {hook && (
        <section
          className="card p-3 space-y-2 text-sm"
          aria-label="GitHub webhook"
          aria-live="polite"
        >
          <h3 className="font-semibold">
            {hook.state === "pending"
              ? "Webhook pending"
              : hook.state === "connected"
                ? "Webhook connected"
                : hook.address
                  ? "Set up the webhook by hand"
                  : "Waiting for a public webhook address"}
          </h3>
          {hook.address && <p className="break-all select-all">{showHiddenChars(hook.address)}</p>}
          {hook.reason && <p>{showHiddenChars(hook.reason)}</p>}
          {hook.state === "manual" && hook.address && (
            <>
              <p>
                In GitHub, open the repository’s Webhooks settings. Use the address above and choose
                these events:
              </p>
              <ul className="list-disc pl-5">
                {hook.events.map((event) => (
                  <li key={event}>
                    {event === "pull_request" ? "Pull requests" : showHiddenChars(event)}
                  </li>
                ))}
              </ul>
              {validation?.pipeline &&
                validation.trigger &&
                (state.saved ||
                  validation.status === "unchanged" ||
                  validation.status === "skipped") && (
                  <a
                    className={linkClass}
                    href={`/projects/${project}/pipelines/${validation.pipeline}#trigger-${validation.trigger}`}
                  >
                    Make a webhook secret in Runvo
                  </a>
                )}
            </>
          )}
        </section>
      )}
      <section aria-labelledby="setup-permissions" className="space-y-2">
        <h3 id="setup-permissions" className="font-semibold">
          Permissions
        </h3>
        {report.permissions.length ? (
          <ul className="list-disc pl-5 space-y-1 text-sm">
            {report.permissions.map((line) => (
              <li key={line}>{showHiddenChars(line)}</li>
            ))}
          </ul>
        ) : (
          <p className="text-sm">None needed for these choices.</p>
        )}
      </section>
      <Texts texts={report.pipelines} />
    </>
  );
}

function tabDraft(project: ProjectId) {
  const name = `runvo.project-setup.${project}`;
  return {
    get() {
      try {
        return sessionStorage.getItem(name) ?? undefined;
      } catch {
        return undefined;
      }
    },
    set(value: string) {
      try {
        sessionStorage.setItem(name, value);
      } catch {
        /* Storage can be blocked by browser settings. */
      }
    },
  };
}

const bodies = {
  repository: Repository,
  work: Work,
  checks: Checks,
  models: Models,
  notifications: Notices,
};

export function ProjectSetupPage({
  client,
  project,
  device,
  onHome,
}: {
  client: Client;
  project: ProjectId;
  device: Device;
  onHome: () => void;
}) {
  const { screen, state } = useScreen(
    () => openSetup(client, project, tabDraft(project), device),
    [client, project, device],
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const step = state?.step;
  const ready = state?.inventory.is === "ready";
  const finished = step === "summary" && Boolean(state?.saved);
  useEffect(() => {
    if (ready && step) heading.current?.focus();
  }, [ready, step]);
  useEffect(() => {
    if (!screen) return;
    window.addEventListener("pagehide", screen.leave);
    return () => window.removeEventListener("pagehide", screen.leave);
  }, [screen]);
  const body = step && step !== "summary" ? bodies[step] : undefined;
  const Body = body;
  return (
    <PageShell onHome={onHome}>
      <div className="space-y-5">
        <a className={linkClass} href={`/projects/${project}`}>
          Back to project
        </a>
        <h1 className="text-2xl font-bold break-words">
          Set up <ProjectName client={client} id={project} />
        </h1>
        {!state || state.inventory.is === "loading" ? (
          <p role="status">Loading setup…</p>
        ) : state.inventory.is === "failed" ? (
          <ProblemsList problems={state.inventory.problems} />
        ) : (
          <div className="grid gap-5 md:grid-cols-[12rem_minmax(0,1fr)]">
            <nav aria-label="Setup steps">
              <ol className="grid grid-cols-2 gap-1 md:grid-cols-1">
                {state.steps.map(({ id, name, state: progress }) => (
                  <li key={id}>
                    <button
                      type="button"
                      aria-current={id === step ? "step" : undefined}
                      disabled={Boolean(state.busy)}
                      className="btn w-full min-h-11 flex flex-wrap justify-between! gap-x-2 text-left text-sm aria-[current=step]:border-[var(--brand)]! aria-[current=step]:bg-[var(--brand-soft)]!"
                      onClick={() => void screen?.go(id)}
                    >
                      <span>{name}</span>
                      <small>{progress}</small>
                    </button>
                  </li>
                ))}
              </ol>
            </nav>
            <section className="space-y-4 min-w-0" aria-labelledby="setup-question">
              <h2
                id="setup-question"
                ref={heading}
                tabIndex={-1}
                className="text-xl font-bold scroll-mt-20"
              >
                {state.steps.find(({ id }) => id === step)?.question}
              </h2>
              {state.problems.length > 0 && (
                <ul role="alert" className="list-disc pl-5 text-sm text-[var(--bad)]">
                  {[...new Set(state.problems)].map((message) => (
                    <li key={message}>{showHiddenChars(message)}</li>
                  ))}
                </ul>
              )}
              {state.inventory.old && (
                <p role="status" className="text-sm">
                  Setup may be out of date.
                </p>
              )}
              {screen && Body && (
                <fieldset className="min-w-0 space-y-4" disabled={Boolean(state.busy)}>
                  <Body screen={screen} state={{ ...state, inventory: state.inventory }} />
                </fieldset>
              )}
              {state.needs.length > 0 && (
                <ul className="space-y-2 text-sm">
                  {state.needs.map(({ detail, label, destination }) => (
                    <li key={label}>
                      {detail && <p>{showHiddenChars(detail)}</p>}
                      <a className={linkClass} href={settingsLink(project, destination)}>
                        {label}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
              {step === "summary" && <Summary state={state} project={project} />}
              <div className="flex flex-wrap items-center gap-3">
                {step === "summary" ? (
                  <button
                    type="button"
                    className="btn btn-primary min-h-11"
                    disabled={Boolean(state.busy)}
                    onClick={() =>
                      state.preview || state.saved
                        ? void screen?.save()
                        : void screen?.go("summary")
                    }
                  >
                    {state.busy === "save"
                      ? "Setting up…"
                      : state.busy === "preview"
                        ? "Checking choices…"
                        : state.saved
                          ? "Set up again"
                          : state.preview
                            ? "Set up"
                            : "Preview setup"}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary min-h-11"
                    disabled={Boolean(state.busy)}
                    onClick={() => void screen?.next()}
                  >
                    Continue
                  </button>
                )}
                {finished ? (
                  <a className="btn min-h-11" href={`/projects/${project}`}>
                    Go to project
                  </a>
                ) : (
                  <button
                    type="button"
                    className="btn min-h-11"
                    disabled={Boolean(state.busy)}
                    onClick={() => screen?.skip()}
                  >
                    Skip for now
                  </button>
                )}
              </div>
            </section>
          </div>
        )}
      </div>
    </PageShell>
  );
}
