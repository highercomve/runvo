import type { PipelineProposal } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { PipelineId, Problem } from "@runvo/core";
import { findHiddenChars, showHiddenChars, simpleDiff } from "@runvo/screens";
import { useEffect, useMemo, useState } from "react";
import { ProblemsList } from "./components";
import { useWatch } from "./useScreen";

/** A pipeline can look different from what it does. */
export function HiddenYamlChars({ yaml }: { yaml: string }) {
  const lines = useMemo(() => findHiddenChars(yaml), [yaml]);
  return lines.length ? (
    <div role="alert" className="ed-banner ed-banner-asks text-xs">
      Hidden or direction-changing characters found on{" "}
      {lines.map(({ line, codes }) => `line ${line} (${codes.join(", ")})`).join("; ")}.
    </div>
  ) : null;
}

export function ProposalDifference({ before, after }: { before: string; after: string }) {
  const lines = useMemo(() => simpleDiff(before, after, 2000, true), [before, after]);
  // Adjacent lines with the same marker share one text node.
  const groups: { mark: string; text: string; start: number }[] = [];
  let position = 0;
  let last: (typeof groups)[number] | undefined;
  for (const { kind, text } of lines) {
    const mark = kind === "add" ? "+" : kind === "remove" ? "-" : " ";
    const shown = `${mark} ${showHiddenChars(text.replace(/\n$/, ""))}\n`;
    if (last?.mark === mark) last.text += shown;
    else {
      last = { mark, text: shown, start: position };
      groups.push(last);
    }
    position++;
  }
  return (
    <section
      // biome-ignore lint/a11y/noNoninteractiveTabindex: The scrollable diff needs a keyboard focus target.
      tabIndex={0}
      aria-label="YAML difference lines"
      className="rounded-lg border p-3 text-sm max-h-96 overflow-auto"
    >
      <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">
        {groups.map(({ mark, text, start }) => (
          <span
            key={start}
            style={{
              backgroundColor:
                mark === "+" ? "var(--good-soft)" : mark === "-" ? "var(--bad-soft)" : undefined,
            }}
          >
            {text}
          </span>
        ))}
      </pre>
    </section>
  );
}

function ProposalCard({
  client,
  proposal,
  onDone,
}: {
  client: Client;
  proposal: PipelineProposal;
  onDone: (text: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [problems, setProblems] = useState<Problem[]>([]);
  const stale = proposal.changed || problems.some(({ code }) => code === "changed_meanwhile");
  const base = `/projects/${proposal.project}/pipelines`;
  const editor = proposal.pipeline ? `${base}/${proposal.pipeline}/edit` : `${base}/new`;

  async function decide(decision: "save" | "reject") {
    if (busy) return;
    setBusy(true);
    setProblems([]);
    try {
      const result = await client.call(
        "pipeline.decide_proposal",
        decision === "save" ? { id: proposal.id, decision } : { id: proposal.id, decision, reason },
      );
      if (result.ok) onDone(decision === "save" ? "Pipeline saved." : "Proposal rejected.");
      else setProblems(result.problems);
    } finally {
      setBusy(false);
    }
  }

  return (
    <article
      className="card p-4 min-w-0 space-y-3 break-words"
      id={`proposal-${proposal.id}`}
      tabIndex={-1}
    >
      <h3 className="font-semibold">
        {proposal.pipeline ? (
          <a className="underline" href={`${base}/${proposal.pipeline}`}>
            Pipeline change
          </a>
        ) : (
          "New pipeline"
        )}{" "}
        proposed by {showHiddenChars(proposal.keyName)}
      </h3>
      <p className="text-sm">{showHiddenChars(proposal.why)}</p>
      {stale ? (
        <p role="status" className="text-sm font-medium">
          The pipeline changed meanwhile. Open the proposal in the editor to review it against the
          current version.
        </p>
      ) : null}
      {proposal.problems.length > 0 ? (
        <ProblemsList problems={proposal.problems} title="YAML check" />
      ) : null}
      {proposal.warnings?.length ? (
        <ul className="list-disc pl-5 text-sm">
          {proposal.warnings.map(({ step, text }) => (
            <li key={step}>
              {showHiddenChars(step)}. {text}
            </li>
          ))}
        </ul>
      ) : null}
      <HiddenYamlChars yaml={proposal.yaml} />
      {problems.length > 0 ? <ProblemsList problems={problems} /> : null}
      <details className="space-y-2">
        <summary className="cursor-pointer text-sm font-medium">YAML difference</summary>
        <ProposalDifference before={proposal.baseYaml} after={proposal.yaml} />
      </details>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn-primary min-h-[44px]"
          disabled={busy || stale || proposal.problems.length > 0}
          onClick={() => void decide("save")}
        >
          Save it
        </button>
        <a className="btn min-h-[44px]" href={`${editor}?proposal=${proposal.id}`}>
          Open in the editor
        </a>
        <button
          type="button"
          className="btn min-h-[44px]"
          aria-expanded={rejecting}
          disabled={busy}
          onClick={() => setRejecting(!rejecting)}
        >
          Reject
        </button>
      </div>
      {rejecting ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void decide("reject");
          }}
        >
          <label className="block text-sm font-medium" htmlFor={`reason-${proposal.id}`}>
            Reason for rejection
          </label>
          <textarea
            id={`reason-${proposal.id}`}
            className="input w-full"
            maxLength={500}
            required
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
          <button
            type="submit"
            className="btn btn-danger min-h-[44px]"
            disabled={busy || !reason.trim()}
          >
            Reject proposal
          </button>
        </form>
      ) : null}
    </article>
  );
}

export function PipelineProposals({
  client,
  pipeline,
  focus,
  openCount,
}: {
  client: Client;
  pipeline?: PipelineId;
  focus?: PipelineProposal["id"];
  openCount?: (count: number | undefined) => void;
}) {
  const [cursor, setCursor] = useState<string>();
  const [done, setDone] = useState<string>();
  const page = useWatch(
    () => client.watch("pipeline.proposals", { pipeline, next: cursor }),
    [client, pipeline, cursor],
  );
  const focused = useWatch(
    () => (focus ? client.watch("pipeline.proposal", { id: focus }) : undefined),
    [client, focus],
  );
  const items = page.is === "ready" ? page.value.items : undefined;
  const next = page.is === "ready" ? page.value.next : undefined;
  const stalePage = page.is === "ready" && page.old;
  const target =
    focused.is === "ready" && "yaml" in focused.value && focused.value.state === "open"
      ? focused.value
      : undefined;
  const extra = target && !items?.some(({ id }) => id === target.id) ? target : undefined;
  useEffect(() => {
    openCount?.(page.is === "ready" && !stalePage ? page.value.openCount : undefined);
  }, [page, openCount, stalePage]);
  useEffect(() => {
    if (!focus || !(extra || items?.some(({ id }) => id === focus))) return;
    const item = document.getElementById(`proposal-${focus}`);
    item?.focus();
    item?.scrollIntoView({ block: "start" });
  }, [focus, items, extra]);

  if (!items?.length && !extra && !done && !cursor && page.is !== "failed" && !stalePage)
    return null;
  return (
    <section className="min-w-0 space-y-3" aria-label="Pipeline proposals">
      <h2 className="text-lg font-semibold">Pipeline proposals</h2>
      {page.is === "failed" ? (
        <ProblemsList problems={page.problems} title="Could not load pipeline proposals" />
      ) : null}
      {stalePage ? <p role="status">Pipeline proposals may be out of date.</p> : null}
      {done ? <p role="status">{done}</p> : null}
      {extra ? (
        <ProposalCard key={extra.id} client={client} proposal={extra} onDone={setDone} />
      ) : null}
      {items?.map((proposal) => (
        <ProposalCard key={proposal.id} client={client} proposal={proposal} onDone={setDone} />
      ))}
      <div className="flex flex-wrap gap-2">
        {cursor ? (
          <button type="button" className="btn" onClick={() => setCursor(undefined)}>
            Newest proposals
          </button>
        ) : null}
        {next ? (
          <button type="button" className="btn" onClick={() => setCursor(next)}>
            Older proposals
          </button>
        ) : null}
      </div>
    </section>
  );
}
