import type { ConnectionView, SecretView } from "@runvo/api";
import {
  type Caller,
  maskToolTokens,
  ok,
  type ProjectId,
  type RunId,
  refuse,
  type SecretId,
  toolTokenStream,
} from "@runvo/core";
import type { Clock, Mask, ReadTx, Row, Tx, Vault } from "@runvo/ports";
import type { Connections, Make } from "../interfaces";
import { textRetentionEnded } from "../retention/age";

type SecretRef = { id: SecretId; version: number; as: string };

const VALID_NAME = /^[A-Z][A-Z0-9_]*$/;

const RESERVED =
  /^(RUNVO_|GIT_|HOME$|PATH$|PWD$|SHELL$|USER$|LOGNAME$|TMPDIR$|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$)/;

function useOf(
  tx: ReadTx,
  name: string,
  project?: ProjectId,
): { id: Row<"pipelines">["id"]; name: string }[] {
  return tx
    .table("pipelines")
    .find()
    .filter((pipeline) => !pipeline.removedAt && (!project || pipeline.project === project))
    .filter(
      (pipeline) =>
        project !== undefined ||
        !tx
          .table("secrets")
          .find({ name, project: pipeline.project })
          .some((row) => !row.removedAt),
    )
    .filter((pipeline) => {
      const saved = tx.table("pipeline_versions").get(`${pipeline.id}/${pipeline.version}`);
      return (
        saved?.compiled.steps.some(
          ({ step }) => step.type !== "approval" && step.secrets?.includes(name),
        ) ?? false
      );
    })
    .map(({ id, name }) => ({ id, name }));
}

function view(tx: ReadTx, row: Row<"secrets">): SecretView {
  return {
    id: row.id,
    ...(row.project && { project: row.project }),
    name: row.name,
    version: row.version,
    on: row.on,
    createdAt: row.createdAt,
    ...(row.replacedAt && { replacedAt: row.replacedAt }),
    usedBy: useOf(tx, row.name, row.project),
    ...(row.problem && { problem: row.problem }),
  };
}

export const UNREADABLE = "Hidden: Runvo can't open the secrets of this run.";

function everyPiece(change: (text: string) => string): Mask {
  return {
    text: change,
    stream() {
      const pieces: string[] = [];
      return {
        add: (piece) => void pieces.push(change(piece)),
        take: () => pieces.shift(),
        hide() {},
        end() {},
      };
    },
  };
}

const TOKEN_LINES: Mask = { text: maskToolTokens, stream: toolTokenStream };

function combineMasks(secret: string, tool: string): string {
  return secret.replace(/[\s\S]/g, (char, at: number) => (tool[at] === "*" ? "*" : char));
}

function hideToolTokens(secrets: Mask): Mask {
  return {
    text: (text) => combineMasks(secrets.text(text), maskToolTokens(text)),
    stream() {
      const secret = secrets.stream();
      const tool = toolTokenStream();
      let hidden: string | undefined;
      return {
        add(piece, lineEnd) {
          secret.add(piece);
          tool.add(piece, lineEnd);
        },
        take() {
          hidden ??= secret.take();
          if (hidden === undefined) return undefined;
          const found = tool.take();
          if (found === undefined) return undefined;
          const rest = combineMasks(hidden, found);
          hidden = undefined;
          return rest;
        },
        hide() {
          secret.hide();
          tool.hide();
        },
        end() {
          secret.end();
          tool.end();
        },
      };
    },
  };
}

export const HIDE_ALL = everyPiece(() => UNREADABLE);

/** The encrypted value of one version, as long as it is kept. */
const boxOf = (
  row: Row<"secrets" | "connections"> | undefined,
  version: number,
): string | undefined =>
  row?.old.find((item) => item.version === version)?.sealed ??
  (row?.version === version && row.sealed ? row.sealed : undefined);

/**
 * Hides every secret that a step of this run was given, since files and results pass them on. If
 * one can't be opened, nothing may be shown.
 */
export function maskFor(tx: ReadTx, vault: Vault | undefined, run: RunId): Mask {
  const executions = tx.table("executions").find({ run });
  const refs = new Map(
    executions
      .flatMap((item) => item.secretRefs ?? [])
      .map((ref) => [`${ref.id}/${ref.version}`, ref]),
  );
  if (!refs.size) return TOKEN_LINES;
  if (!vault) return HIDE_ALL;
  try {
    const secrets = vault.mask(
      [...refs.values()].map(({ id, version }) => {
        const sealed = boxOf(tx.table("secrets").get(id), version);
        if (!sealed) throw new Error("This version isn't kept any more.");
        return vault.open(sealed, id, version);
      }),
    );
    return hideToolTokens(secrets);
  } catch {
    return HIDE_ALL;
  }
}

/**
 * The values for one step. Nothing if one of them was deleted or switched off meanwhile, or can't
 * be opened.
 */
export function openSecrets(
  tx: ReadTx,
  vault: Vault | undefined,
  refs: SecretRef[],
): (SecretRef & { value: string })[] | undefined {
  if (!refs.length) return [];
  if (!vault) return undefined;
  const found: (SecretRef & { value: string })[] = [];
  for (const ref of refs) {
    const row = tx.table("secrets").get(ref.id);
    const sealed = boxOf(row, ref.version);
    if (!row?.on || !sealed) return undefined;
    try {
      found.push({ ...ref, value: vault.open(sealed, ref.id, ref.version) });
    } catch {
      return undefined;
    }
  }
  return found;
}

function blockInUse(tx: Tx, id: SecretId): void {
  const byVersion = new Map<number, import("@runvo/core").ExecutionId[]>();
  for (const execution of tx
    .table("executions")
    .find()
    .filter((item) => !item.logOver)) {
    for (const ref of execution.secretRefs ?? []) {
      if (ref.id !== id) continue;
      byVersion.set(ref.version, [...(byVersion.get(ref.version) ?? []), execution.id]);
    }
  }
  for (const request of tx
    .table("start_requests")
    .find()
    .filter(
      (item) =>
        item.connectionId === id &&
        item.state === "checking" &&
        item.checkExecution &&
        item.connectionVersion !== undefined,
    )) {
    const version = request.connectionVersion;
    const execution = request.checkExecution;
    if (version !== undefined && execution)
      byVersion.set(version, [...(byVersion.get(version) ?? []), execution]);
  }
  for (const [version, executions] of byVersion)
    tx.jobs.add({
      key: `block_secret:${id}/${version}`,
      job: { do: "block_secret", secret: id, version, executions },
    });
}

/**
 * Forgets the values that nothing needs any more. A step that may still be started again, or whose
 * log isn't saved, needs its own to hide them.
 */
export function pruneOldSecrets(tx: Tx, now: number): void {
  const secrets = tx
    .table("secrets")
    .find()
    .filter((row) => row.old.length);
  const connections = tx
    .table("connections")
    .find()
    .filter((row) => row.old.length);
  if (!secrets.length && !connections.length) return;
  const needed = new Set<string>();
  if (secrets.length) {
    const kept = new Map<RunId, boolean>();
    for (const { run, logOver, secretRefs = [] } of tx.table("executions").find()) {
      if (!secretRefs.length) continue;
      if (!kept.has(run)) {
        const saved = tx.table("runs").get(run);
        kept.set(run, !saved?.facts.restartsExpired || !textRetentionEnded(saved, now));
      }
      if (kept.get(run) || !logOver)
        for (const ref of secretRefs) needed.add(`${ref.id}/${ref.version}`);
    }
  }
  for (const { connectionId, connectionVersion } of tx
    .table("start_requests")
    .find({ state: "checking" }))
    needed.add(`${connectionId}/${connectionVersion}`);
  const stillNeeded = (row: Row<"secrets" | "connections">) =>
    row.old.filter(({ version }) => needed.has(`${row.id}/${version}`));
  for (const row of secrets)
    if (stillNeeded(row).length < row.old.length)
      tx.table("secrets").replace(row, { ...row, old: stillNeeded(row) });
  for (const row of connections)
    if (stillNeeded(row).length < row.old.length)
      tx.table("connections").replace(row, { ...row, old: stillNeeded(row) });
}

function connectionView(tx: ReadTx, row: Row<"connections">): ConnectionView {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    state: row.problem ? "broken" : row.account ? "works" : "unchecked",
    on: row.on,
    address: row.address,
    ...(row.account && { account: row.account }),
    ...(row.problem && { problem: row.problem }),
    usedBy: tx
      .table("pipelines")
      .find()
      .filter(
        (pipeline) =>
          !pipeline.removedAt &&
          tx.table("pipeline_versions").get(`${pipeline.id}/${pipeline.version}`)?.compiled.pipeline
            .workspace?.connection === row.name,
      )
      .map(({ id, name }) => ({ id, name })),
  };
}

function addressOf(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  try {
    const address = new URL(input);
    if (
      address.protocol !== "https:" ||
      address.username ||
      address.password ||
      address.search ||
      address.hash ||
      address.pathname !== "/"
    )
      return undefined;
    return address.origin;
  } catch {
    return undefined;
  }
}

export const secretRevision = (row: Pick<Row<"secrets">, "id" | "version"> | undefined) =>
  row && `${row.id}/${row.version}`;

export function saveSecret(
  tx: Tx,
  clock: Clock,
  vault: Vault | undefined,
  who: Caller,
  input: { project?: ProjectId; name: string; value: string },
  replaces?: { basis?: string },
) {
  if (!vault) return refuse("unavailable", "Secrets are unavailable. Check the master key.");
  if (!VALID_NAME.test(input.name) || RESERVED.test(input.name))
    return refuse(
      "invalid",
      "Use capital letters, numbers and underscores. This name is reserved.",
    );
  if (input.value.length < 4)
    return refuse(
      "invalid",
      "A secret must have at least 4 characters so it can be hidden in logs.",
    );
  if (new TextEncoder().encode(input.value).length > 65_536)
    return refuse("invalid", "A secret must be 64 KB or less.");
  if (input.project && !tx.table("projects").get(input.project))
    return refuse("not_found", "There is no such project.");
  const before = tx
    .table("secrets")
    .find({ name: input.name, ...(input.project && { project: input.project }) })
    .find((row) => row.project === input.project && row.removedAt === undefined);
  if (replaces && replaces.basis !== secretRevision(before))
    return refuse(
      "changed_meanwhile",
      "The saved secret changed. Review the replacement before giving it.",
    );
  const id = before?.id ?? (clock.newId() as SecretId);
  const version = (before?.version ?? 0) + 1;
  const sealed = vault.seal(input.value, id, version);
  const row: Row<"secrets"> = before
    ? {
        ...before,
        version,
        sealed,
        old: [...before.old, { version: before.version, sealed: before.sealed }],
        on: true,
        problem: undefined,
        replacedAt: clock.now(),
      }
    : {
        id,
        ...(input.project && { project: input.project }),
        name: input.name,
        version,
        sealed,
        old: [],
        on: true,
        createdAt: clock.now(),
        createdBy: who.actor,
      };
  if (before) tx.table("secrets").replace(before, row);
  else tx.table("secrets").add(row);
  pruneOldSecrets(tx, clock.now());
  tx.events.add({
    at: clock.now(),
    about: { ...(input.project && { project: input.project }) },
    is: "connections",
    data: null,
  });
  return ok(view(tx, row));
}

export const makeConnections: Make<Connections> = ({ store, clock, vault }) => ({
  async "connection.list"() {
    return ok(
      store.read((tx) =>
        tx
          .table("connections")
          .find()
          .filter((row) => !row.removedAt)
          .map((row) => connectionView(tx, row)),
      ),
    );
  },
  async "connection.save"(who, input) {
    if (!vault) return refuse("unavailable", "Connections are unavailable. Check the master key.");
    if (input.kind !== "github" && input.kind !== "gitlab")
      return refuse("unavailable", "Only GitHub and GitLab connections are ready.");
    const kind = input.kind;
    const address = addressOf(input.settings.address);
    const token = input.settings.token;
    if (!address) return refuse("invalid", "Enter an HTTPS host address without a path or login.");
    if (
      typeof token !== "string" ||
      token.length < 4 ||
      new TextEncoder().encode(token).length > 65_536
    )
      return refuse("invalid", "Enter a token of 4 to 65536 bytes.");
    return store.change((tx) => {
      const before = input.id
        ? tx.table("connections").get(input.id as SecretId)
        : tx
            .table("connections")
            .find()
            .find((row) => row.name === input.name && !row.removedAt);
      if (input.id && !before) return refuse("not_found", "There is no such connection.");
      if (before && before.removedAt) return refuse("not_found", "There is no such connection.");
      if (before && before.name !== input.name)
        return refuse("invalid", "Keep the connection name when replacing its token.");
      if (
        tx
          .table("connections")
          .find()
          .some((row) => row.name === input.name && row.id !== before?.id && !row.removedAt)
      )
        return refuse("invalid", "This connection name is already used.");
      const id = before?.id ?? (clock.newId() as SecretId);
      const version = (before?.version ?? 0) + 1;
      const sealed = vault.seal(token, id, version);
      const row: Row<"connections"> = before
        ? {
            ...before,
            kind,
            address,
            version,
            sealed,
            old: [...before.old, { version: before.version, sealed: before.sealed }],
            on: true,
            problem: undefined,
            account: undefined,
            replacedAt: clock.now(),
          }
        : {
            id,
            kind,
            name: input.name,
            address,
            version,
            sealed,
            old: [],
            on: true,
            createdAt: clock.now(),
            createdBy: who.actor,
          };
      if (before) tx.table("connections").replace(before, row);
      else tx.table("connections").add(row);
      pruneOldSecrets(tx, clock.now());
      tx.events.add({ at: clock.now(), about: {}, is: "connections", data: null });
      return ok(connectionView(tx, row));
    });
  },
  async "connection.test"(_who, input) {
    if (!vault) return refuse("unavailable", "Connections are unavailable. Check the master key.");
    const row = store.read((tx) => tx.table("connections").get(input.id as SecretId));
    if (!row || row.removedAt) return refuse("not_found", "There is no such connection.");
    const endpoint =
      row.kind === "github"
        ? row.address === "https://github.com"
          ? "https://api.github.com/user"
          : `${row.address}/api/v3/user`
        : `${row.address}/api/v4/user`;
    let account: string | undefined;
    let problem: string | undefined;
    try {
      const token = vault.open(row.sealed, row.id, row.version);
      const response = await fetch(endpoint, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status >= 300 && response.status < 400)
        problem = "The provider redirected the request. Check its address.";
      else if (!response.ok) problem = "The provider did not accept this token.";
      else {
        const reader = response.body?.getReader();
        if (!reader) throw new Error("No provider answer.");
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const piece = await reader.read();
          if (piece.done) break;
          size += piece.value.length;
          if (size >= 65_536) {
            await reader.cancel();
            problem = "The provider answer is too large.";
            break;
          }
          chunks.push(piece.value);
        }
        const body: unknown = problem
          ? undefined
          : JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (typeof body === "object" && body !== null) {
          const candidate =
            "login" in body
              ? body.login
              : "username" in body
                ? body.username
                : "name" in body
                  ? body.name
                  : undefined;
          if (
            typeof candidate === "string" &&
            /^[\w.-]{1,100}$/.test(candidate) &&
            !candidate.toLowerCase().includes(token.toLowerCase())
          )
            account = candidate;
        }
        if (!account && !problem)
          problem = "The provider did not say which account this token belongs to.";
      }
    } catch {
      problem = "The provider could not be reached.";
    }
    return store.change((tx) => {
      const current = tx.table("connections").get(row.id);
      if (!current || current.version !== row.version)
        return refuse("changed_meanwhile", "This connection changed. Test it again.");
      const next = { ...current, account, problem };
      tx.table("connections").replace(current, next);
      return ok(connectionView(tx, next));
    });
  },
  async "connection.delete"(_who, input) {
    return store.change((tx) => {
      const row = tx.table("connections").get(input.id as SecretId);
      if (!row || row.removedAt) return refuse("not_found", "There is no such connection.");
      tx.table("connections").replace(row, {
        ...row,
        on: false,
        sealed: "",
        old: [...row.old, { version: row.version, sealed: row.sealed }],
        removedAt: clock.now(),
      });
      blockInUse(tx, row.id);
      pruneOldSecrets(tx, clock.now());
      tx.events.add({ at: clock.now(), about: {}, is: "connections", data: null });
      return ok(null);
    });
  },
  async "connection.switch"(_who, input) {
    return store.change((tx) => {
      const row = tx.table("connections").get(input.id as SecretId);
      if (!row || row.removedAt) return refuse("not_found", "There is no such connection.");
      let next = { ...row, on: input.on };
      if (input.on && !row.on) {
        if (!vault) return refuse("unavailable", "The connection cannot be opened.");
        try {
          const version = row.version + 1;
          next = {
            ...next,
            version,
            sealed: vault.seal(vault.open(row.sealed, row.id, row.version), row.id, version),
            old: [...row.old, { version: row.version, sealed: row.sealed }],
          };
        } catch {
          return refuse("unavailable", "The connection cannot be opened.");
        }
      }
      if (row.on !== input.on) {
        tx.table("connections").replace(row, next);
        if (!input.on) blockInUse(tx, row.id);
        else pruneOldSecrets(tx, clock.now());
      }
      tx.events.add({ at: clock.now(), about: {}, is: "connections", data: null });
      return ok(connectionView(tx, next));
    });
  },
  async "secret.list"() {
    return ok(
      store.read((tx) =>
        tx
          .table("secrets")
          .find()
          .filter((row) => row.removedAt === undefined)
          .map((row) => view(tx, row)),
      ),
    );
  },
  async "secret.save"(who, input) {
    return store.change((tx) => saveSecret(tx, clock, vault, who, input));
  },
  async "secret.switch"(_who, input) {
    return store.change((tx) => {
      const row = tx.table("secrets").get(input.id);
      if (!row || row.removedAt) return refuse("not_found", "There is no such secret.");
      let next = { ...row, on: input.on };
      if (input.on && !row.on) {
        if (!vault) return refuse("unavailable", "The secret cannot be opened.");
        try {
          const version = row.version + 1;
          next = {
            ...next,
            version,
            sealed: vault.seal(vault.open(row.sealed, row.id, row.version), row.id, version),
            old: [...row.old, { version: row.version, sealed: row.sealed }],
          };
        } catch {
          return refuse("unavailable", "The secret cannot be opened.");
        }
      }
      if (row.on !== input.on) {
        tx.table("secrets").replace(row, next);
        if (!input.on) blockInUse(tx, row.id);
        else pruneOldSecrets(tx, clock.now());
      }
      tx.events.add({
        at: clock.now(),
        about: { ...(row.project && { project: row.project }) },
        is: "connections",
        data: null,
      });
      return ok(view(tx, next));
    });
  },
  async "secret.delete"(_who, input) {
    return store.change((tx) => {
      const row = tx.table("secrets").get(input.id);
      if (!row || row.removedAt) return refuse("not_found", "There is no such secret.");
      tx.table("secrets").replace(row, {
        ...row,
        on: false,
        sealed: "",
        old: [...row.old, { version: row.version, sealed: row.sealed }],
        removedAt: clock.now(),
      });
      blockInUse(tx, row.id);
      pruneOldSecrets(tx, clock.now());
      tx.events.add({
        at: clock.now(),
        about: { ...(row.project && { project: row.project }) },
        is: "connections",
        data: null,
      });
      return ok(null);
    });
  },
  forStep(tx, project, names, trust) {
    if (trust !== "trusted" && names.length)
      return refuse("not_allowed", "An untrusted run cannot use secrets.");
    const rows = tx.table("secrets").find();
    const found: { id: SecretId; version: number; as: string }[] = [];
    for (const name of names) {
      const row =
        rows.find((item) => item.project === project && item.name === name && !item.removedAt) ??
        rows.find((item) => !item.project && item.name === name && !item.removedAt);
      if (!row?.on) return refuse("unavailable", `Secret ${name} is missing or switched off.`);
      found.push({ id: row.id, version: row.version, as: name });
    }
    return ok(found);
  },
  forCheckout(tx, name, origin, version) {
    if (!vault) return refuse("unavailable", "Connections are unavailable. Check the master key.");
    const row = tx
      .table("connections")
      .find()
      .find((item) => item.name === name && item.on && !item.removedAt);
    if (!row) return refuse("unavailable", `Connection ${name} is missing or switched off.`);
    if (row.address !== origin)
      return refuse("not_allowed", "The repository host does not match its connection.");
    const chosen = version ?? row.version;
    const sealed = boxOf(row, chosen);
    if (!sealed) return refuse("unavailable", "The connection version is unavailable.");
    try {
      return ok({ id: row.id, version: chosen, value: vault.open(sealed, row.id, chosen) });
    } catch {
      return refuse("unavailable", "The connection cannot be opened.");
    }
  },
});

/** Suggestions may contain a credential even when it was not passed to this run. */
function knownSecretValues(tx: ReadTx, vault: Vault | undefined): string[] | undefined {
  const rows = [...tx.table("secrets").find(), ...tx.table("connections").find()];
  const entries = rows.flatMap((row) =>
    [row, ...row.old]
      .filter(({ sealed }) => sealed)
      .map(({ sealed, version }) => ({ id: row.id, sealed, version })),
  );
  if (!entries.length) return [];
  if (!vault) return undefined;
  try {
    return entries.map(({ id, sealed, version }) => vault.open(sealed, id, version));
  } catch {
    return undefined;
  }
}

/**
 * The name of the secret or connection whose value stands in a text. A short value, such as "test",
 * stands in many texts by chance and doesn't count.
 */
export function namedSecretIn(
  tx: ReadTx,
  vault: Vault | undefined,
): (text: string) => string | undefined {
  if (!vault) return () => undefined;
  const known = [...tx.table("secrets").find(), ...tx.table("connections").find()].flatMap(
    (row) => {
      const values = [row, ...row.old].flatMap(({ sealed, version }) => {
        try {
          return sealed ? [vault.open(sealed, row.id, version)] : [];
        } catch {
          return [];
        }
      });
      const long = values.filter((value) => value.length >= 8);
      return long.length ? [{ name: row.name, mask: vault.mask(long) }] : [];
    },
  );
  return (text) => known.find(({ mask }) => mask.text(text) !== text)?.name;
}

export function knownSecretIn(tx: ReadTx, vault: Vault | undefined): (text: string) => boolean {
  const values = knownSecretValues(tx, vault);
  if (!values) return () => true;
  if (!values.length || !vault) return () => false;
  const mask = vault.mask(values);
  const short = values.filter((value) => value.length > 0 && value.length < 4);
  return (text) => mask.text(text) !== text || short.some((value) => text.includes(value));
}

export function explainerMask(
  tx: ReadTx,
  vault: Vault | undefined,
  partial = false,
): (text: string) => string {
  const values = knownSecretValues(tx, vault);
  if (!values) return HIDE_ALL.text;
  const mask = vault?.mask(values);
  const short = values.filter((value) => value.length > 0 && value.length < 4);
  return (text) => {
    if (partial && mask && values.length) {
      const stream = mask.stream();
      stream.add(text);
      stream.hide();
      text = stream.take() ?? "";
    }
    const hidden = maskToolTokens(mask?.text(text) ?? text)
      .replace(/(?:sk-ant-|sk-proj-|sk-|sess-|eyJ)[\w.-]{8,}/g, "***")
      .replace(/(\bBearer\s+)[\w.+/=-]+/gi, "$1***");
    return hidden
      .split(/(\*\*\*)/)
      .map((part) =>
        part === "***" ? part : short.reduce((safe, value) => safe.replaceAll(value, "***"), part),
      )
      .join("");
  };
}

/** Also hide a known secret pasted into an input or answer, even before any step runs. */
export function maskRunText(
  tx: ReadTx,
  vault: Vault | undefined,
  run: RunId,
): (text: string) => string {
  const values = knownSecretValues(tx, vault);
  if (!values) return HIDE_ALL.text;
  const used = maskFor(tx, vault, run);
  const known = vault && values.length ? vault.mask(values) : undefined;
  const short = values.filter((value) => value.length > 0 && value.length < 4);
  return (text) => {
    const hidden = used.text(text);
    if (hidden === UNREADABLE) return hidden;
    const pasted = short.reduce(
      (safe, value) => safe.replaceAll(value, "*".repeat(value.length)),
      known?.text(text) ?? text,
    );
    return combineMasks(hidden, pasted);
  };
}
