import type { ProjectView } from "@runvo/api";
import type { Client } from "@runvo/client";
import { DEFAULT_FOOTER, footerLine, footerProblem, type Problem, validFooter } from "@runvo/core";
import { useEffect, useRef, useState } from "react";
import { ProblemsList } from "./components";

const example = {
  pipeline: "Review pull request",
  step: "security",
  run: "7f3a0000-0000-7000-8000-000000000000",
};

export function ProjectFooter({ client, project }: { client: Client; project: ProjectView }) {
  const saved = project.footer ?? DEFAULT_FOOTER;
  const [draft, setDraft] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Problem[]>([]);
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    if (window.location.hash === "#footer") section.current?.scrollIntoView({ block: "start" });
  }, []);

  const valid = validFooter(draft.template);
  const dirty =
    draft.template !== saved.template ||
    draft.comments !== saved.comments ||
    draft.descriptions !== saved.descriptions;
  return (
    <section id="footer" ref={section} className="space-y-2">
      <h2 className="text-lg font-bold">Runvo footer</h2>
      <p className="text-sm">
        A last line on what steps write to GitHub and GitLab, so that people see where it came from.
        Commands such as <code>gh api</code> get around it.
      </p>
      <form
        className="card p-4 space-y-3"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!valid || busy) return;
          setBusy(true);
          setProblems([]);
          try {
            const result = await client.call("project.footer.save", {
              project: project.id,
              ...draft,
            });
            if (!result.ok) setProblems(result.problems);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="block space-y-1">
          <span className="font-semibold">Footer text</span>
          <input
            className="input block w-full max-w-xl"
            value={draft.template}
            onChange={(event) => setDraft({ ...draft, template: event.target.value })}
            aria-describedby="footer-help"
          />
        </label>
        <p id="footer-help" className="text-sm">
          Use {"{pipeline}"}, {"{step}"} and {"{run}"} for the values from each step.{" "}
          {footerProblem}
        </p>
        {valid && (
          <div>
            <p className="text-sm font-semibold">Preview with example values</p>
            <p className="whitespace-pre-wrap break-words" aria-live="polite">
              {footerLine(draft.template, example)}
            </p>
          </div>
        )}
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={draft.comments}
            onChange={(event) => setDraft({ ...draft, comments: event.target.checked })}
          />
          Comments and reviews
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={draft.descriptions}
            onChange={(event) => setDraft({ ...draft, descriptions: event.target.checked })}
          />
          Descriptions of new issues and pull requests
        </label>
        <ProblemsList problems={problems} />
        <button
          type="submit"
          className="btn btn-primary min-h-[44px]"
          disabled={!valid || !dirty || busy}
        >
          {draft.comments || draft.descriptions ? "Approve footer" : "Save footer settings"}
        </button>
      </form>
    </section>
  );
}
