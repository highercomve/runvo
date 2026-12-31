import type { RunView } from "@runvo/api";
import { Link } from "@tanstack/react-router";

export function RunRelations({ run }: { run: RunView }) {
  if (!run.follows && !run.startedRuns?.length) return null;
  return (
    <nav
      className="card flex flex-wrap gap-x-4 gap-y-2 px-4 py-3 text-sm"
      aria-label="Related runs"
    >
      {run.follows && (
        <Link to="/runs/$runId" params={{ runId: run.follows }} className="underline">
          Follows source run
        </Link>
      )}
      {run.startedRuns?.map((id, index) => (
        <Link key={id} to="/runs/$runId" params={{ runId: id }} className="underline">
          Started run{run.startedRuns && run.startedRuns.length > 1 ? ` ${index + 1}` : ""}
        </Link>
      ))}
    </nav>
  );
}
