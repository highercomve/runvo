import { RUNNER_PROTOCOL_VERSION, type RunnerRequests } from "@runvo/protocol";
import type { RunnerContainers } from "./containers";

/**
 * Stands in for the runner when its database is missing or belongs to another installation: it
 * stops everything of ours, starts nothing and writes nothing.
 */
export function makeLockedRunner(
  containers: Pick<RunnerContainers, "list" | "look" | "signal" | "installations" | "releaseLive">,
  why: string,
  graceSeconds = 10,
): Omit<RunnerRequests, "versions"> {
  const killAt = new Map<string, number>();
  async function running(): Promise<string[]> {
    const facts = await Promise.all((await containers.list()).map(({ id }) => containers.look(id)));
    return facts.filter((one) => one.state === "running").map((one) => one.id);
  }

  async function stopAll(): Promise<void> {
    for (const id of await running()) {
      const at = killAt.get(id);
      if (at === undefined) {
        killAt.set(id, performance.now() + graceSeconds * 1000);
        await containers.signal(id, "term");
      } else if (performance.now() > at) await containers.signal(id, "kill");
    }
  }
  // It never ends: a start sent just before the crash may still arrive.
  void (async () => {
    for (;;) {
      await stopAll().catch(() => {});
      await Bun.sleep(250);
    }
  })();

  const confirmed = async () => ({ confirmed: true }) as const;
  const no = () => {
    throw new Error(`Runvo is locked: ${why}`);
  };
  return {
    launch: async () => ({ admitted: false, why: "locked", again: false }),
    stop: confirmed,
    raise_epoch: confirmed,
    block: confirmed,
    lock: confirmed,
    update_mode: async () => ({ quiet: (await running()).length === 0 }),
    inspect: async () => null,
    list: async () => [],
    list_installations: () => containers.installations(),
    claim_live: no,
    release_live: (firstOriginal) => containers.releaseLive(firstOriginal),
    usage: async () => ({
      diskFreeMb: 0,
      memoryFreeMb: 0,
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      gitlabTools: true,
      toolFooters: true,
      locked: why,
    }),
    collect: no,
    publish: no,
    take_back: no,
    copy: no,
    delete_files: no,
    attach: no,
    tidy_attachments: no,
    cleanup: no,
    prepare_image: no,
    set_allowed_images: no,
    tidy_skills: no,
    auth_session: no,
    clean_login: no,
    use_login: no,
    read_log: no,
    read_workspace: no,
    read_artifact: no,
    read_spool: no,
    connect_shim: no,
    open_terminal: no,
  };
}
