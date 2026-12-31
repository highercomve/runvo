import type { Operations, RunView } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { Problem } from "@runvo/core";
import { formatBytes } from "@runvo/screens";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ConfirmBox, ProblemsList } from "./components";

const label = "Free up space";
const runs = (count: number) => `${count} ${count === 1 ? "run" : "runs"}`;
const size = (bytes: number) => `about ${formatBytes(bytes)}`;
type Preview = Operations["system.space_to_free"]["out"];

export function FreeUpSpace({
  client,
  run,
  disabled,
  onOpenPipeline,
}: {
  client: Client;
  run?: Pick<RunView, "id" | "canFreeSpace" | "spaceCleanupPending" | "spaceFreedAt">;
  disabled?: boolean;
  onOpenPipeline?: () => void;
}) {
  const id = run?.id;
  const visible = !run || run.canFreeSpace;
  const cleanup = run?.spaceCleanupPending || run?.spaceFreedAt !== undefined;
  const notice = useRef<HTMLParagraphElement>(null);
  const restoreFocus = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const working = useRef(false);
  const [busy, setBusy] = useState(false);
  const [bytes, setBytes] = useState<number>();
  const [preview, setPreview] = useState<Preview>();
  const [problems, setProblems] = useState<Problem[]>([]);
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!id || !visible) return;
    let current = true;
    void client.call("system.space_to_free", { id }).then((result) => {
      if (current && result.ok) setBytes(result.value.bytes);
    });
    return () => {
      current = false;
    };
  }, [client, id, visible]);
  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    if (cleanup && notice.current) {
      if (document.activeElement === document.body || document.activeElement === trigger.current)
        notice.current.focus();
      restoreFocus.current = false;
    } else if (!busy && !preview && trigger.current) {
      if (document.activeElement === document.body) trigger.current.focus();
      if (!id || problems.length) restoreFocus.current = false;
    }
  }, [busy, cleanup, id, preview, problems.length]);

  const close = () => {
    setPreview(undefined);
    trigger.current?.focus();
  };

  const act = async (confirmed?: Preview) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setProblems([]);
    setStatus("");
    try {
      if (confirmed) {
        restoreFocus.current = true;
        const result = await client.call("system.free_up_space", { id, basis: confirmed.basis });
        setPreview(undefined);
        if (!result.ok) setProblems(result.problems);
        else
          setStatus(
            result.value.runs
              ? `Cleanup queued for ${runs(result.value.runs)}.`
              : "There are no saved run files to release.",
          );
      } else {
        const result = await client.call("system.space_to_free", { id });
        if (!result.ok) setProblems(result.problems);
        else if (result.value.runs) setPreview(result.value);
        else setStatus("There are no saved run files to release.");
      }
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  if (cleanup) {
    const at = run?.spaceFreedAt;
    return (
      <div className="card p-4 space-y-2 text-sm">
        <p ref={notice} tabIndex={-1} role="status">
          {at === undefined ? (
            "Its saved files are queued for deletion."
          ) : (
            <>
              Its files were deleted to free up space on{" "}
              <time dateTime={new Date(at).toISOString()}>
                {new Date(at).toLocaleDateString("en-GB", {
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                })}
              </time>
              .
            </>
          )}
        </p>
        {onOpenPipeline ? (
          <button type="button" className="btn min-h-[44px]" onClick={onOpenPipeline}>
            Open pipeline to start a new run
          </button>
        ) : null}
      </div>
    );
  }
  if (!visible) return null;
  const target = id ? "this run" : runs(preview?.runs ?? 0);
  const estimate = preview?.bytes === undefined ? "" : ` (${size(preview.bytes)})`;
  return (
    <div className="space-y-2 min-w-0">
      <button
        ref={trigger}
        type="button"
        className="btn min-h-[44px]"
        disabled={disabled || busy}
        onClick={() => void act()}
      >
        {label}
        {id && bytes !== undefined ? ` (${size(bytes)})` : ""}
      </button>
      {preview ? (
        <ConfirmBox
          text={`Delete the saved files of ${target}${estimate} and remove Resume and Restart. Your results, artifacts, logs and conversations stay, and you can still start the pipeline as a new run.`}
          label={label}
          disabled={disabled || busy}
          onConfirm={() => void act(preview)}
          onCancel={close}
        />
      ) : null}
      <ProblemsList problems={problems} />
      {status ? (
        <p className="text-sm" role="status">
          {status}
        </p>
      ) : null}
    </div>
  );
}
