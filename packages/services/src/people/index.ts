import { inputs, type Operations } from "@runvo/api";
import {
  type Actor,
  type Caller,
  checkTimeZone,
  ok,
  type Result,
  refuse,
  type UserId,
} from "@runvo/core";
import type { Listener, ReadTx, Row, Tx } from "@runvo/ports";
import type { Make, People } from "../interfaces";
import { pairTelegram } from "../notifications/telegram/settings";

const MINUTE = 60_000;
const SESSION = 30 * 24 * 60 * MINUTE;
const CODE_LIFE = 15 * MINUTE;
const CODE_TRIES = 5;
const PASSWORD_TRIES = 10;
type Code = { hash: string; until: number; tries: number };

const KEY_PREFIX = "runvo_";
const hash = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
/** The id of the session row that belongs to a cookie. */
export const sessionId = (cookie: string): string => hash(cookie);
/** Whether a CLI key allows seeing this project. */
export const allowsPipeline = (who: Caller, pipeline: string): boolean =>
  !who.key?.pipelines || who.key.pipelines.some((id) => id === pipeline);

export const allowsProject = (who: Caller, project: string): boolean =>
  !who.key || who.key.projects === "all" || who.key.projects.some((id) => id === project);

/** For private actions and WebSockets: `Origin` must be exactly the address of the listener. */
export const originAllowed = (origin: string | undefined, address: string): boolean =>
  origin === new URL(address).origin;
/** The first user; in v1 the only one who may do anything. */
export const ownerOf = (tx: ReadTx) => tx.table("users").find().at(-1);
export const desktopRevocation = (fingerprint: string) => `desktop_revoked/${fingerprint}`;
export function revokeKey(tx: Tx, key: Row<"api_keys">) {
  if (key.may === "desktop_notifications")
    tx.table("settings").add({ id: desktopRevocation(key.hash), value: true });
  tx.table("api_keys").remove(key.id);
}

export const makePeople: Make<People> = (ports) => {
  const { store, clock } = ports;
  const failed = new Map<string, number[]>();
  /** Apart from passwords, so that a forgotten program with an old key never keeps its owner out. */
  const wrongKeys = new Map<string, number[]>();
  const isSetUp = (tx: ReadTx): boolean =>
    Boolean(ownerOf(tx) || tx.table("settings").get("owner_set_up"));

  const audit = (
    tx: Tx,
    action: "person.sign_in" | "person.set_up",
    listener: Listener,
    address: string,
    by?: Actor,
  ) =>
    tx.table("audit").add({
      id: clock.newId(),
      at: clock.now(),
      ...(by && { by }),
      entry: listener === "public_app" ? "public_app" : "app",
      action,
      about: address,
      allowed: Boolean(by),
    });

  function session(tx: Tx, user: UserId, listener: Listener) {
    const cookie = clock.secret();
    const now = clock.now();
    const until = now + SESSION;
    tx.table("sessions").add({
      id: sessionId(cookie),
      user,
      listener,
      csrf: clock.secret(),
      createdAt: now,
      lastUsed: now,
      until,
    });
    return ok({ cookie, until });
  }

  function endSessions(tx: Tx, user: UserId): void {
    for (const row of tx.table("push_subscriptions").find({ user }))
      tx.table("push_subscriptions").remove(row.id);
    for (const row of tx.table("sessions").find({ user })) tx.table("sessions").remove(row.id);
  }

  /** Counts the attempt, so a wrong code is used up even if nothing else happens. */
  function useCode(tx: Tx, code: string): Result<null> {
    if (isSetUp(tx)) return refuse("not_allowed", "The owner is already set up. Sign in instead.");
    const row = tx.table("settings").get("setup_code");
    const saved = row?.value as Code | undefined;
    if (!row || !saved || saved.until <= clock.now())
      return refuse("not_allowed", "The setup code has expired. Restart the server for a new one.");
    if (saved.tries >= CODE_TRIES)
      return refuse("not_allowed", "Too many attempts. Restart the server for a new setup code.");
    tx.table("settings").replace(row, { id: row.id, value: { ...saved, tries: saved.tries + 1 } });
    return saved.hash === hash(code.trim())
      ? ok(null)
      : refuse("not_allowed", "That setup code is wrong.");
  }

  async function setUp(
    { code, name, password, timeZone }: Operations["person.set_up"]["in"],
    listener: Listener,
    address: string,
  ) {
    const zone = timeZone && checkTimeZone(timeZone);
    const checked = store.change((tx) => {
      const used = useCode(tx, code);
      if (!used.ok) audit(tx, "person.set_up", listener, address);
      return used;
    });
    if (!checked.ok) return checked;
    const stored = await Bun.password.hash(password);
    return store.change((tx) => {
      if (isSetUp(tx))
        return refuse("not_allowed", "The owner is already set up. Sign in instead.");
      const id = clock.newId() as UserId;
      tx.table("users").add({ id, name, secret: stored, createdAt: clock.now() });
      tx.table("settings").add({ id: "owner_set_up", value: true });
      if (zone && zone.ok) tx.table("settings").add({ id: "owner_time_zone", value: zone.value });
      tx.table("settings").remove("setup_code");
      audit(tx, "person.set_up", listener, address, { user: id });
      return session(tx, id, listener);
    });
  }

  async function signIn(password: string, listener: Listener, address: string) {
    const checked = await verifyPassword(password, `sign_in:${address}`);
    return store.change((tx) => {
      const user = checked.ok ? ownerOf(tx) : undefined;
      audit(tx, "person.sign_in", listener, address, user ? { user: user.id } : undefined);
      return checked.ok && user
        ? session(tx, user.id, listener)
        : checked.ok
          ? refuse("not_allowed", "Wrong password.")
          : checked;
    });
  }

  async function verifyPassword(password: string, bucket = "recovery"): Promise<Result<null>> {
    const now = clock.now();
    const recent = (failed.get(bucket) ?? []).filter((at) => at > now - CODE_LIFE);
    if (recent.length >= PASSWORD_TRIES)
      return refuse("not_allowed", "Too many attempts. Try again in 15 minutes.");
    // Counted before the slow check, so that many requests at once don't all get through.
    failed.set(bucket, [...recent, now]);
    const user = store.read(ownerOf);
    // Read again at the end: the password may have been reset during the slow check.
    const right =
      user !== undefined &&
      (await Bun.password.verify(password, user.secret)) &&
      store.read(ownerOf)?.secret === user.secret;
    if (!right) return refuse("not_allowed", "Wrong password.");
    // Only this attempt: others that are still being checked keep counting.
    failed.set(
      bucket,
      (failed.get(bucket) ?? []).toSpliced((failed.get(bucket) ?? []).indexOf(now), 1),
    );
    return ok(null);
  }

  const userOf = (who: Caller) => ("user" in who.actor ? who.actor.user : undefined);
  const notYet = async () => refuse("unavailable", "This isn't available yet.");
  const onlyByPage = async () => refuse("invalid", "Use the sign-in page.");

  return {
    verifyPassword,
    async open(proof, listener, address) {
      const elsewhere = refuse(
        "not_allowed",
        "This only works on the machine itself or the private address.",
      );
      if ("code" in proof) {
        const given = inputs["person.set_up"].safeParse(proof);
        if (!given.success)
          return refuse(
            "invalid",
            "Give the setup code, a name and a password of at least 12 characters.",
          );
        return listener === "public_app" ? elsewhere : setUp(given.data, listener, address);
      }
      const given = inputs["person.sign_in"].safeParse(proof);
      if (!given.success) return refuse("invalid", "Give your password.");
      if (!("password" in given.data))
        return refuse("unavailable", "Passkeys aren't available yet.");
      return listener === "public_app" ? elsewhere : signIn(given.data.password, listener, address);
    },
    callerOf({ cookie, csrf, write }, listener) {
      const now = clock.now();
      const found = store.read((tx) => {
        const row = cookie ? tx.table("sessions").get(sessionId(cookie)) : undefined;
        return row &&
          row.until > now &&
          row.listener === listener &&
          tx.table("users").get(row.user)
          ? row
          : undefined;
      });
      if (!found) return refuse("signed_out", "Please sign in.");
      if (write && csrf !== found.csrf)
        return refuse("not_allowed", "This page is out of date. Reload it and try again.");
      if (now - found.lastUsed > MINUTE)
        store.change((tx) => void tx.table("sessions").replace(found, { ...found, lastUsed: now }));
      return ok({
        actor: { user: found.user },
        entry: listener === "public_app" ? "public_app" : "app",
      });
    },
    callerByKey(key, listener, address, desktopFeed) {
      const publicApp = listener === "public_app";
      if (publicApp && !desktopFeed)
        return refuse("signed_out", "Keys only work on the machine itself or the private address.");
      const now = clock.now();
      const recent = (wrongKeys.get(address) ?? []).filter((at) => at > now - CODE_LIFE);
      const tooMany = () =>
        refuse(
          desktopFeed ? "unavailable" : "not_allowed",
          "Too many attempts. Try again in 15 minutes.",
        );
      if (publicApp && recent.length >= PASSWORD_TRIES) return tooMany();
      const digest = key.startsWith(KEY_PREFIX) ? hash(key) : undefined;
      const found = digest
        ? store.read((tx) => {
            const row = tx.table("api_keys").find({ hash: digest }, { limit: 1 })[0];
            return row && tx.table("users").get(row.user) ? row : undefined;
          })
        : undefined;
      if (!found || (publicApp && found.may !== "desktop_notifications")) {
        if (recent.length >= PASSWORD_TRIES) return tooMany();
        wrongKeys.set(address, [...recent, now]);
        if (
          desktopFeed &&
          digest &&
          store.read((tx) => tx.table("settings").get(desktopRevocation(digest)))
        )
          return refuse("not_allowed", "This desktop key was revoked.");
        return refuse("signed_out", "This key doesn't work.");
      }
      if (found.lastUsed === undefined || now - found.lastUsed > MINUTE) {
        store.change((tx) => {
          const current = tx.table("api_keys").get(found.id);
          if (current) tx.table("api_keys").replace(current, { ...current, lastUsed: now });
        });
      }
      return ok({
        actor: { user: found.user },
        entry: "cli",
        key: {
          id: found.id,
          name: found.name,
          may: found.may,
          projects: found.projects,
          ...(found.pipelines && { pipelines: found.pipelines }),
          ...(found.propose && { propose: found.propose }),
        },
      });
    },
    async resetPassword(password) {
      const given = inputs["person.set_up"].shape.password.safeParse(password);
      if (!given.success) return refuse("invalid", "Use a password of 12 to 1000 characters.");
      const secret = await Bun.password.hash(given.data);
      const done = store.change((tx) => {
        const user = ownerOf(tx);
        if (!user)
          return refuse(
            "not_found",
            "There is no owner yet. Open Runvo and set it up with the setup code first.",
          );
        tx.table("users").replace(user, { ...user, secret });
        endSessions(tx, user.id);
        tx.table("audit").add({
          id: clock.newId(),
          at: clock.now(),
          by: { service: "app", id: "setup" },
          entry: "service",
          action: "person.reset_password",
          about: user.id,
          allowed: true,
        });
        return ok(null);
      });
      // Whoever tried the forgotten password too often can sign in at once.
      if (done.ok) failed.clear();
      return done;
    },
    close(cookie, device) {
      store.change((tx) => {
        const session = sessionId(cookie);
        const user = tx.table("sessions").get(session)?.user;
        const subscriptions = tx.table("push_subscriptions");
        for (const row of subscriptions.find({ session })) subscriptions.remove(row.id);
        if (user && device)
          for (const row of subscriptions.find({ user, device })) subscriptions.remove(row.id);
        tx.table("sessions").remove(session);
      });
    },
    setUpCode() {
      return store.change((tx) => {
        if (isSetUp(tx)) return undefined;
        const code = clock.secret().slice(0, 12);
        tx.table("settings").remove("setup_code");
        tx.table("settings").add({
          id: "setup_code",
          value: { hash: hash(code), until: clock.now() + CODE_LIFE, tries: 0 } satisfies Code,
        });
        return code;
      });
    },

    async "person.me"(who) {
      const id = userOf(who);
      const user = id && store.read((tx) => tx.table("users").get(id));
      // The CSRF value belongs to the session, which only the Door knows.
      return user
        ? ok({
            id: user.id,
            name: user.name,
            entry: who.entry,
            ...(who.key && { keyMay: who.key.may }),
            ...(who.key?.propose && { keyPropose: true as const }),
            csrf: "",
          })
        : refuse("signed_out", "Please sign in.");
    },
    async "person.sign_out"(who, { everywhere }) {
      const user = userOf(who);
      if (everywhere && user) store.change((tx) => endSessions(tx, user));
      return ok(null);
    },
    "person.set_up": onlyByPage,
    "person.sign_in": onlyByPage,
    async "person.pair"(who, input) {
      return input.with === "telegram" ? pairTelegram(ports, who) : notYet();
    },
    async "person.keys"(who) {
      const user = userOf(who);
      if (!user) return refuse("signed_out", "Please sign in.");
      return ok(
        store.read((tx) =>
          tx
            .table("api_keys")
            .find({ user })
            .map(({ id, name, may, projects, pipelines, propose, lastUsed }) => ({
              id,
              name,
              may,
              projects,
              ...(pipelines && { pipelines }),
              ...(propose && { propose }),
              ...(lastUsed !== undefined && { lastUsed }),
            })),
        ),
      );
    },
    async "person.make_key"(who, { name, may, projects, pipelines, propose }) {
      const user = userOf(who);
      if (!user) return refuse("signed_out", "Please sign in.");
      if (may === "use_everything" && pipelines)
        return refuse("invalid", "Use everything requires all pipelines in the selected projects.");
      const key = `${KEY_PREFIX}${clock.secret()}`;
      const id = clock.newId();
      const createdAt = clock.now();
      const chosen: "all" | import("@runvo/core").ProjectId[] =
        projects === "all" ? "all" : [...new Set(projects)];
      if (chosen !== "all" && chosen.length === 0)
        return refuse("invalid", "Choose at least one project or all projects.", {
          field: "projects",
        });
      return store.change((tx) => {
        if (chosen !== "all") {
          for (const project of chosen) {
            const row = tx.table("projects").get(project);
            if (!row || row.removedAt !== undefined)
              return refuse("not_found", "There is no such project.");
          }
        }
        const selected = pipelines && [...new Set(pipelines)];
        for (const pipeline of selected ?? []) {
          const row = tx.table("pipelines").get(pipeline);
          if (
            !row ||
            row.removedAt !== undefined ||
            (chosen !== "all" && !chosen.includes(row.project))
          )
            return refuse("not_found", "There is no such pipeline in the chosen projects.");
        }
        const view = {
          id,
          name,
          may,
          projects: chosen,
          ...(selected && { pipelines: selected }),
          ...(propose && { propose }),
        };
        tx.table("api_keys").add({ ...view, user, hash: hash(key), createdAt });
        return ok({ key, view });
      });
    },
    async "person.revoke_key"(who, { id }) {
      const user = userOf(who);
      if (!user) return refuse("signed_out", "Please sign in.");
      return store.change((tx) => {
        const row = tx.table("api_keys").get(id);
        if (!row || row.user !== user) return refuse("not_found", "There is no such key.");
        revokeKey(tx, row);
        return ok(null);
      });
    },
  };
};
