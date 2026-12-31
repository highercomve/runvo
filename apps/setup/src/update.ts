import { Database } from "bun:sqlite";
import { chmodSync, chownSync, existsSync } from "node:fs";
import { join } from "node:path";
import { appVersion, migrateApp, storeProblem } from "@runvo/db";
import { openInstallation } from "@runvo/installation";
import { journalProblem, migrateJournal, runnerVersion } from "@runvo/runner";

const [volume, action] = process.argv.slice(2);
const id = process.env.RUNVO_INSTALLATION;
if (!id) throw new Error("The installation is required.");
const installation = openInstallation(id);
const folder = "/volume";

if (volume === "agent-shared" && action === "mark") {
  const marked = await installation.mark(volume, folder);
  if (!marked.ok)
    throw new Error(marked.problems[0]?.text ?? "Could not mark the shared skills volume.");
  process.exit(0);
}

if (volume !== "runner" && volume !== "app") throw new Error("The database is required.");
const database = join(folder, volume === "app" ? "app.db" : "runner.db");
const settings = { database, installation: id };

const checked =
  action === "migrate" || action === "finish"
    ? await installation.hold(volume, folder)
    : await installation.check(volume, folder);

if (!checked.ok) throw new Error(checked.problems[0]?.text ?? "The database volume does not fit.");
const problem = volume === "app" ? storeProblem(database, id) : journalProblem(settings);
if (problem) throw new Error(problem);

if (action === "version") {
  console.log(volume === "app" ? appVersion(database) : runnerVersion(database));
} else if (action === "migrate") {
  if (volume === "app") {
    const cancelled = new Error("The update was cancelled.");
    try {
      migrateApp(database, id, () => {
        if (existsSync("/update-state/update-cancel")) throw cancelled;
      });
    } catch (error) {
      if (error !== cancelled) throw error;
      process.exitCode = 3;
    }
  } else migrateJournal(settings);
} else if (action === "finish" && volume === "app") {
  const db = new Database(database, { readwrite: true, create: false });
  try {
    db.run("PRAGMA synchronous = FULL");
    db.run("DELETE FROM settings WHERE id = 'update'");
  } finally {
    db.close(true);
  }
} else if (action === "check-keys" && volume === "app") {
  const db = new Database(database, { readonly: true });
  try {
    if (db.query("SELECT 1 FROM settings WHERE id = 'keys'").get())
      throw new Error(
        "The keys volume is missing. Restore a backup into a new folder with ./setup --from.",
      );
  } finally {
    db.close(true);
  }
} else if (action === "keys" && volume === "app") {
  // The stopped database has already confirmed that this old installation never had a key.
  const keys = "/keys";
  const marked = await installation.mark("keys", keys);
  if (!marked.ok) throw new Error(marked.problems[0]?.text ?? "Could not mark the keys volume.");
  chownSync(keys, 2000, 2000);
  chmodSync(keys, 0o700);
} else {
  throw new Error("Unknown database operation.");
}
