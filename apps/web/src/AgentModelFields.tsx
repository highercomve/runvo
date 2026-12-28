import type { Client } from "@runvo/client";
import { showHiddenChars } from "@runvo/screens";
import { ProblemsList } from "./components";
import { useWatch } from "./useScreen";

type Choice = { agent: string; model?: string; effort?: string };

export function AgentModelFields({ client, choice, onChange, label }: { client: Client; choice: Choice; onChange: (choice: Choice) => void; label: string }) {
  const agents = useWatch(() => client.watch("agent.list", {}), [client]);
  const clis = agents.is === "ready" ? agents.value : [];
  const cli = clis.find(({ agent }) => agent === choice.agent);
  const login = cli?.state === "ready" ? cli.login : undefined;
  const models = useWatch(() => (login ? client.watch("agent.choices", { login }) : undefined), [client, login]);
  const choices = login && models.is === "ready" ? models.value.models : [];
  const efforts = choices.find(({ id }) => id === choice.model)?.efforts ?? [];
  return (
    <>
      <label className="block space-y-1">
        <span>{label}</span>
        <select className="input w-full" required value={choice.agent} onChange={(event) => onChange({ agent: event.target.value })}>
          <option value="">Choose an agent</option>
          {!cli && choice.agent ? <option value={choice.agent}>{showHiddenChars(choice.agent)}</option> : null}
          {clis.map((agent) => (
            <option key={agent.agent} value={agent.agent}>
              {showHiddenChars(agent.name)}
              {agent.state !== "ready" ? " (not signed in)" : ""}
            </option>
          ))}
        </select>
      </label>
      <label className="block space-y-1">
        <span>Model</span>
        <select className="input w-full" value={choice.model ?? ""} onChange={(event) => onChange({ agent: choice.agent, model: event.target.value || undefined })}>
          <option value="">Default</option>
          {choice.model && !choices.some(({ id }) => id === choice.model) ? <option value={choice.model}>{showHiddenChars(choice.model)}</option> : null}
          {choices.map(({ id, name }) => (
            <option key={id} value={id}>
              {showHiddenChars(name)}
            </option>
          ))}
        </select>
      </label>
      {login && models.is === "failed" ? <ProblemsList problems={models.problems} /> : null}
      {efforts.length || choice.effort ? (
        <label className="block space-y-1">
          <span>Effort</span>
          <select className="input w-full" value={choice.effort ?? ""} onChange={(event) => onChange({ ...choice, effort: event.target.value || undefined })}>
            <option value="">Default</option>
            {choice.effort && !efforts.includes(choice.effort) ? <option value={choice.effort}>{showHiddenChars(choice.effort)}</option> : null}
            {efforts.map((effort) => (
              <option key={effort} value={effort}>
                {showHiddenChars(effort)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </>
  );
}
