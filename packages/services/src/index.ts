export * from "./agents";
export { UNREADABLE } from "./connections";
export * from "./door";
export * from "./inbox";
export * from "./interfaces";
export * from "./jobs";
export * from "./live";
export { pollTelegram } from "./notifications/telegram/poll";
export * from "./people";
export * from "./pipelines";
export * from "./projects";
export * from "./runs";
export * from "./starts";
export * from "./system";
export type { BackupFolder } from "./system/scheduled-backups";
export * from "./triggers";

import type { Ports } from "@runvo/ports";
import { makeAgents } from "./agents";
import { makeChat } from "./chat";
import { makeConnections } from "./connections";
import { makeDoor } from "./door";
import { makeInbox } from "./inbox";
import type { Services } from "./interfaces";
import { makeKnowledge } from "./knowledge";
import { makeLive } from "./live";
import { makePeople } from "./people";
import { makePipelines } from "./pipelines";
import { makeProjects } from "./projects";
import { makeRuns } from "./runs";
import { makeSkills } from "./skills";
import { makeStarts } from "./starts";
import { makeSystem } from "./system";
import { makeTools } from "./tools";
import { makeTriggers } from "./triggers";

/** All modules put together. */
export function makeServices(ports: Ports): Services {
  const all = (): Services => services;
  const services: Services = {
    door: makeDoor(ports, all),
    projects: makeProjects(ports, all),
    pipelines: makePipelines(ports, all),
    starts: makeStarts(ports, all),
    runs: makeRuns(ports, all),
    inbox: makeInbox(ports, all),
    agents: makeAgents(ports, all),
    chat: makeChat(ports, all),
    skills: makeSkills(ports, all),
    knowledge: makeKnowledge(ports, all),
    people: makePeople(ports, all),
    system: makeSystem(ports, all),
    triggers: makeTriggers(ports, all),
    live: makeLive(ports, all),
    connections: makeConnections(ports, all),
    tools: makeTools(ports, all),
  };
  return services;
}
