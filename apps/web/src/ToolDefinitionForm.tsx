import { type ExecutionId, type SavedTool, toolDefinition } from "@runvo/core";
import type { openTools } from "@runvo/screens";
import { type FormEvent, useId, useState } from "react";

type Screen = ReturnType<typeof openTools>;
type Check = { ticket: ExecutionId; previous?: string; digest: string };

function Field({
  label,
  help,
  example,
  initial = "",
  required = false,
  maxLength = 256,
  multiline = false,
  readOnly = false,
}: {
  label: string;
  help: string;
  example: string;
  initial?: string;
  required?: boolean;
  maxLength?: number;
  multiline?: boolean;
  readOnly?: boolean;
}) {
  const id = useId();
  const props = {
    id,
    "aria-describedby": `${id}-help`,
    name: label,
    defaultValue: initial,
    required,
    maxLength,
    readOnly,
    className: "input block w-full min-w-0",
  };
  return (
    <div className="space-y-1 min-w-0">
      <label htmlFor={id} className="block text-sm font-semibold">
        {label}
      </label>
      {multiline ? (
        <textarea {...props} className="textarea block w-full min-w-0" rows={2} />
      ) : (
        <input {...props} />
      )}
      <span
        id={`${id}-help`}
        className="block text-sm break-words"
        style={{ color: "var(--muted)" }}
      >
        {help} Example <code>{example}</code>
      </span>
    </div>
  );
}

export function ToolDefinitionForm({
  current,
  screen,
  busy,
  close,
  initialCheck,
}: {
  current?: SavedTool;
  screen: Screen;
  busy: boolean;
  close(): void;
  initialCheck?: Check;
}) {
  const [usesLogin, setUsesLogin] = useState(!!current?.login);
  const [location, setLocation] = useState(
    current?.login?.location && "variable" in current.login.location ? "variable" : "home",
  );
  const [problem, setProblem] = useState("");
  const [check, setCheck] = useState<Check | undefined>(initialCheck);
  const [name, setName] = useState(current?.id ?? "");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setProblem("");
    const form = new FormData(event.currentTarget);
    const get = (label: string) => String(form.get(label) ?? "").trim();
    const list = (label: string) => get(label).split(/\s+/).filter(Boolean);
    const args = (label: string) => {
      const value: unknown = JSON.parse(get(label));
      if (!Array.isArray(value) || !value.every((part: unknown) => typeof part === "string"))
        throw new Error("Use a JSON list of arguments.");
      return value;
    };
    let login: Record<string, unknown> | undefined;
    if (usesLogin) {
      try {
        login = {
          command: args("Sign-in command"),
          account: args("Who am I command"),
          location:
            location === "home"
              ? { home: get("Login folder") }
              : { variable: get("Login folder variable") },
          renews: form.has("renews"),
          ...(form.has("echoInput") && { echoInput: true }),
          hosts: list("Sign-in hosts"),
        };
      } catch {
        setProblem('Use JSON lists for the commands, for example ["example", "login"].');
        return;
      }
    }
    const input = toolDefinition.safeParse({
      id: get("Name"),
      image: get("Image"),
      commands: list("Commands"),
      hosts: list("Hosts for use"),
      login,
    });
    if (!input.success) {
      const first = input.error.issues[0];
      setProblem(first?.message ?? "Check the tool settings.");
      return;
    }
    const answer = await screen.write("tool.prepare", input.data);
    if (answer.ok) {
      setName(get("Name"));
      setCheck(answer.value);
    }
  }

  return (
    <form className="card p-4 space-y-4 min-w-0" onSubmit={submit}>
      <h2 className="text-lg font-bold">{current ? `Edit ${current.id}` : "Add a tool"}</h2>
      <div hidden={!!check} className="space-y-4">
        <fieldset disabled={busy || !!check} className="space-y-4 min-w-0">
          <Field
            label="Name"
            help="Use this name in a step's tools list."
            example="jq"
            initial={current?.id}
            required
            maxLength={32}
            readOnly={!!current}
          />
          <Field
            label="Image"
            help="Give the registry image that contains the programs."
            example="registry.example.com/tools/jq:1"
            initial={current?.image}
            required
            maxLength={255}
          />
          <Field
            label="Commands"
            help="List the program names in /tools, separated by spaces."
            example="jq"
            initial={current?.commands.join(" ")}
            required
            maxLength={2080}
          />
          <label className="block space-y-1">
            <span className="text-sm font-semibold">Sign-in method</span>
            <select
              className="input block w-full"
              value={usesLogin ? "terminal" : "none"}
              onChange={(event) => setUsesLogin(event.target.value === "terminal")}
            >
              <option value="none">No login</option>
              <option value="terminal">Command in the terminal</option>
            </select>
            <span className="block text-sm">
              Choose how this tool signs in. Example <code>No login</code> for jq.
            </span>
          </label>
          {usesLogin ? (
            <>
              <Field
                label="Sign-in command"
                help="Give the program and its arguments as a JSON list."
                example={'["example", "login"]'}
                initial={current?.login && JSON.stringify(current.login.command)}
                multiline
                required
                maxLength={8192}
              />
              <Field
                label="Who am I command"
                help="Give a command that prints one line with the account name."
                example={'["example", "whoami"]'}
                initial={current?.login && JSON.stringify(current.login.account)}
                multiline
                required
                maxLength={8192}
              />
              <label className="block space-y-1">
                <span className="text-sm font-semibold">Login location</span>
                <select
                  className="input block w-full"
                  value={location}
                  onChange={(event) => setLocation(event.target.value)}
                >
                  <option value="home">Folder in the home</option>
                  <option value="variable">Variable that names a folder</option>
                </select>
                <span className="block text-sm">
                  Choose where the program saves its login. Example <code>Folder in the home</code>.
                </span>
              </label>
              {location === "home" ? (
                <Field
                  key="home"
                  label="Login folder"
                  help="Enter the folder relative to the home directory."
                  example=".config/example"
                  initial={
                    current?.login?.location && "home" in current.login.location
                      ? current.login.location.home
                      : undefined
                  }
                  required
                  maxLength={128}
                />
              ) : (
                <Field
                  key="variable"
                  label="Login folder variable"
                  help="Enter the variable the tool reads for its login folder."
                  example="EXAMPLE_CONFIG_DIR"
                  initial={
                    current?.login?.location && "variable" in current.login.location
                      ? current.login.location.variable
                      : undefined
                  }
                  required
                  maxLength={64}
                />
              )}
              <label className="flex gap-2 items-start min-h-[44px]">
                <input
                  type="checkbox"
                  name="echoInput"
                  defaultChecked={current?.login?.echoInput}
                />
                <span>
                  <strong>Show what I type</strong>
                  <span className="block text-sm">
                    Use this if the tool hides its own secret input. Example a prompt for a username
                    followed by a hidden password prompt.
                  </span>
                </span>
              </label>
              <label className="flex gap-2 items-start min-h-[44px]">
                <input type="checkbox" name="renews" defaultChecked={current?.login?.renews} />
                <span>
                  <strong>Login changes by itself</strong>
                  <span className="block text-sm">
                    Allow one step at a time to update the login. Example a tool that refreshes its
                    own session.
                  </span>
                </span>
              </label>
              <Field
                label="Sign-in hosts"
                help="List the public hosts needed in the terminal, separated by spaces."
                example="login.example.com"
                initial={current?.login?.hosts.join(" ")}
                maxLength={8320}
              />
            </>
          ) : null}
          <Field
            label="Hosts for use"
            help="List the public hosts the tool needs in steps, separated by spaces."
            example="api.example.com"
            initial={current?.hosts.join(" ")}
            maxLength={8320}
          />
        </fieldset>
      </div>
      {problem ? <p role="alert">{problem}</p> : null}
      {check ? (
        <div className="space-y-2" role="status">
          <p>Image check passed.</p>
          {check.previous && (
            <p className="break-all">
              Current digest <code>{check.previous}</code>
            </p>
          )}
          <p className="break-all">
            Checked digest <code>{check.digest}</code>
          </p>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {check ? (
          <>
            <button
              type="button"
              className="btn btn-primary min-h-[44px]"
              disabled={busy}
              onClick={async () => {
                const result = await screen.write("tool.install", {
                  tool: name,
                  ticket: check.ticket,
                });
                if (result.ok) close();
              }}
            >
              {current ? "Use checked image" : "Add checked tool"}
            </button>
            <button
              type="button"
              className="btn min-h-[44px]"
              disabled={busy}
              onClick={() => setCheck(undefined)}
            >
              Edit fields
            </button>
          </>
        ) : (
          <button type="submit" className="btn btn-primary min-h-[44px]" disabled={busy}>
            Check image
          </button>
        )}
        <button type="button" className="btn min-h-[44px]" disabled={busy} onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
