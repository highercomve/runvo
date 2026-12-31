import { chmod, mkdir, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type Connection = { address: string; key: string };

export const configDir = (): string =>
  process.env.RUNVO_CONFIG_DIR ||
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "runvo");

export const connectionFile = (dir: string): string => join(dir, "credentials.json");

/** Nothing if there is none, or if it is damaged: connecting again repairs both. */
export async function readConnection(dir: string): Promise<Connection | undefined> {
  const kept: Partial<Connection> | undefined = await Bun.file(connectionFile(dir))
    .json()
    .catch(() => undefined);
  return typeof kept?.address === "string" && typeof kept.key === "string"
    ? { address: kept.address, key: kept.key }
    : undefined;
}

/** Address and key change together, so that no key ever goes to the server of another one. */
export async function saveConnection(dir: string, kept: Connection): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const next = `${connectionFile(dir)}.new`;
  await Bun.write(next, JSON.stringify(kept), { mode: 0o600 });
  await chmod(next, 0o600);
  await rename(next, connectionFile(dir));
}
