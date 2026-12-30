import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";

const [database, request, reply] = process.argv.slice(2);
if (!database || !request || !reply) throw new Error("Missing app probe paths.");
using db = new Database(database);
db.exec("CREATE TABLE IF NOT EXISTS c2_probe (value INTEGER NOT NULL)");
db.exec("INSERT INTO c2_probe VALUES (0)");

for (;;) {
  if (readFileSync(request, "utf8").trim() !== "commit") continue;
  try {
    db.exec("UPDATE c2_probe SET value = value + 1");
    writeFileSync(reply, "ok");
  } catch {
    writeFileSync(reply, "failed");
  }
}
