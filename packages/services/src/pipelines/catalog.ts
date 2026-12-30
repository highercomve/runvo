import type { PipelineCatalog } from "@runvo/api";
import type { ProjectId } from "@runvo/core";
import type { ReadTx } from "@runvo/ports";

export function catalogOf(tx: ReadTx, project: ProjectId, scoped: boolean): PipelineCatalog {
  return {
    agents: scoped
      ? []
      : tx
          .table("logins")
          .find()
          .flatMap(({ id, agent, main, folder, expired, models }) =>
            folder && !expired && !main ? [{ login: id, agent, models: models ?? [] }] : [],
          ),
    modelLists: scoped
      ? []
      : tx
          .table("model_lists")
          .find()
          .flatMap(({ id, version, levels, deleted }) =>
            deleted ? [] : [{ name: id, version, levels }],
          ),
    savedAgents: scoped
      ? []
      : tx
          .table("saved_agents")
          .find()
          .flatMap(({ id, deleted, archived }) => {
            if (deleted) return [];
            const versions = tx
              .table("saved_agent_versions")
              .find({ name: id })
              .map(({ id: _id, name: _name, ...version }) => version);
            return [{ name: id, archived, versions }];
          }),
    tools: [
      ...tx
        .table("tool_logins")
        .find()
        .filter(({ projects }) => projects.includes(project))
        .map(({ tool, name, enabled, folder }) => ({
          tool,
          name,
          ready: enabled && !!folder && tx.table("tool_definitions").get(tool)?.enabled !== false,
        })),
      // Used by their name alone.
      ...(scoped
        ? []
        : tx
            .table("tool_definitions")
            .find()
            .flatMap(({ id, login, enabled }) => (login ? [] : [{ tool: id, ready: enabled }]))),
    ],
    secrets: tx
      .table("secrets")
      .find()
      .filter(
        (row) =>
          row.removedAt === undefined && (row.project === project || (!scoped && !row.project)),
      )
      .map(({ name }) => name),
    connections: scoped
      ? []
      : tx
          .table("connections")
          .find()
          .filter((row) => row.removedAt === undefined)
          .map(({ name }) => name),
  };
}
