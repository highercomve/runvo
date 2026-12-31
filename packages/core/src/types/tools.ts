import { z } from "zod";
import type { LoginId } from "./base";
import { gitLabHost } from "./hosts";

export const builtInTool = z.enum(["gh", "glab"]);

export const toolName = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,31}$/,
    "Use up to 32 lowercase letters, digits or hyphens, starting with a letter.",
  );

const commandName = z
  .string()
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,63}$/, "Use a program name such as jq, without a path.");

const argument = z
  .string()
  .max(256)
  .refine(
    (arg) => Array.from(arg).every((char) => char >= " " && char !== "\u007f"),
    "Leave control characters out of command arguments.",
  );

const command = z
  .tuple([commandName], argument)
  .refine((args) => args.length <= 24, "Use at most 24 arguments.");

const homeFolder = z
  .string()
  .max(128)
  .regex(
    /^\.?[a-zA-Z0-9_][a-zA-Z0-9_-]*(?:\/[a-zA-Z0-9_.-]+)*$/,
    "Enter a folder inside the home, such as .config/my-tool.",
  )
  .refine((path) => {
    const parts = path.split("/");
    const first = parts[0] ?? "";
    return (
      !parts.some((part) => part === "." || part === "..") &&
      !/^\.(?:agents?|claude|codex|gemini|local|ssh|git|gnupg|bash|profile|zsh|tcsh|csh|ksh|fish|pam|Xauthority|npmrc|vimrc|inputrc|opencode|pi(?:\/|$))/i.test(
        path,
      ) &&
      !/^\.config\/(?:git|fish|environment\.d|shell|powershell|npm|pip|go|systemd|opencode|claude|codex|gemini|runvo|agy)(?:\/|$)/i.test(
        path,
      ) &&
      (first !== ".config" || parts.length > 1)
    );
  }, "Choose a private folder such as .my-tool or .config/my-tool.");

const folderVariable = z
  .string()
  .max(64)
  .regex(
    /^[A-Z][A-Z0-9_]*_(?:CONFIG|DIR|DIRECTORY|HOME)$/,
    "Use a variable such as MY_TOOL_CONFIG_DIR.",
  )
  .refine(
    (name) =>
      !/^(?:RUNVO|LD|DYLD|NODE|BUN|PYTHON|PERL|RUBY|GIT|GH|GLAB|CLAUDE|CODEX|AGY|XDG|SHELL|JAVA|GODEBUG|ENV|BASH|OPENSSL|SSL|DOCKER|CURL|NPM|GEM|RUSTUP|GOPATH|BUNDLE|DENO|DOTNET|MONO|JVM|JDK|GROOVY|GTK|QT|GI|GIO|LUA|JULIA|R|PIP|VIRTUAL_ENV|VENV|PHP|CARGO|GRADLE|KOTLIN|MAVEN|MVN|COMPOSER|TCL|TCLLIB|TK|VIM|EMACS|FISH|PROMPT|ZSH|GHC|CABAL|STACK|NIX)_/.test(
        name,
      ),
    "Choose a folder variable specific to this tool.",
  );

const hosts = z
  .array(z.string().max(259))
  .max(32)
  .refine(
    (names) => names.every((name) => gitLabHost(name) === name),
    "Enter public host names with optional ports.",
  );

export const toolDefinition = z
  .strictObject({
    id: toolName.refine(
      (name) => !builtInTool.safeParse(name).success,
      "gh and glab are built in.",
    ),
    image: z
      .string()
      .max(255)
      .regex(
        /^[a-z0-9][a-zA-Z0-9_.\-/:@]*$/,
        "Enter a registry image such as registry.example.com/tools/jq:1.",
      ),
    commands: z
      .array(
        commandName.refine(
          (name) =>
            !/^(?:gh|glab|git|sh|bash|dash|ash|zsh|ksh|fish|env|bun|node|runvo.*)$/.test(name),
          "Choose a command name that does not replace a built-in tool or runtime.",
        ),
      )
      .min(1)
      .max(32)
      .refine((names) => new Set(names).size === names.length, "List each command once."),
    hosts,
    login: z
      .strictObject({
        command,
        account: command,
        location: z.union(
          [z.strictObject({ home: homeFolder }), z.strictObject({ variable: folderVariable })],
          {
            error:
              "Choose a private login folder such as .config/my-tool, or a tool-specific variable such as MY_TOOL_CONFIG_DIR.",
          },
        ),
        renews: z.boolean(),
        echoInput: z.boolean().optional(),
        hosts,
      })
      .optional(),
  })
  .refine(
    ({ commands, login }) =>
      !login || [login.command[0], login.account[0]].every((name) => commands.includes(name)),
    "List both sign-in and account commands in Commands.",
  )
  .refine(({ id, login }) => {
    const location = login?.location;
    return (
      !location ||
      !("variable" in location) ||
      location.variable.startsWith(id.toUpperCase().replaceAll("-", "_") + "_")
    );
  }, "Start the folder variable with the tool name. For my-tool, use MY_TOOL_CONFIG_DIR.");

export const toolDigest = z
  .string()
  .max(330)
  .regex(/^[a-z0-9][a-zA-Z0-9_.\-/:]*@sha256:[0-9a-f]{64}$/);

export const savedTool = z
  .strictObject({ ...toolDefinition.shape, digest: toolDigest, enabled: z.boolean() })
  .refine(
    ({ commands, login }) =>
      !login || [login.command[0], login.account[0]].every((name) => commands.includes(name)),
    "List both sign-in and account commands in Commands.",
  )
  .refine(({ id, login }) => {
    const location = login?.location;
    return (
      !location ||
      !("variable" in location) ||
      location.variable.startsWith(id.toUpperCase().replaceAll("-", "_") + "_")
    );
  }, "Start the folder variable with the tool name. For my-tool, use MY_TOOL_CONFIG_DIR.");

export type ToolDefinition = z.infer<typeof toolDefinition>;
export type SavedTool = z.infer<typeof savedTool>;

export type ToolName = z.infer<typeof toolName>;

export const toolReference = z.union([
  z.string(),
  z.strictObject({ use: z.string(), login: z.string().min(1) }),
]);

export type ToolReference = z.infer<typeof toolReference>;

export const WORKSPACE_LOGIN_WARNING =
  "Files inherited from another step can run commands with this login. Choose Works without files to keep those files out.";

export type ToolLoginRef = {
  tool: ToolName;
  id: LoginId;
  name: string;
  host?: string;
  account?: string;
  accountId?: string;
};

export type ToolSelection = Omit<ToolLoginRef, "id"> & { id?: LoginId; definition?: SavedTool };

export type Footer = { template: string; comments: boolean; descriptions: boolean };
export type StepFooter = Omit<Footer, "template"> & { line: string };
