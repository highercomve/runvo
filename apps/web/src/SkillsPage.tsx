import type { Client } from "@runvo/client";
import {
  MAX_SKILL_BYTES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_FILES,
  type Problem,
  readSkill,
  type SkillFile,
  type SkillInfo,
} from "@runvo/core";
import { showHiddenChars } from "@runvo/screens";
import { type FormEvent, useState } from "react";
import { PageShell, ProblemsList } from "./components";
import { useWatch } from "./useScreen";

type Draft = { id?: string; revision?: string; files: SkillFile[] };

const blank = () => ({
  files: [{ path: "SKILL.md", text: "---\nname: \ndescription: \n---\n\n" }],
});

export function SkillsPage({
  client,
  onHome,
  onBack,
}: {
  client: Client;
  onHome: () => void;
  onBack: () => void;
}) {
  const skills = useWatch(() => client.watch("skill.list", {}), [client]);
  const [draft, setDraft] = useState<Draft>();
  const [picked, setPicked] = useState("SKILL.md");
  const [deleting, setDeleting] = useState<SkillInfo>();
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Problem[]>([]);
  const file = draft?.files.find(({ path }) => path === picked);

  async function work(doIt: () => Promise<void>) {
    setProblems([]);
    setBusy(true);
    try {
      await doIt();
    } finally {
      setBusy(false);
    }
  }

  function open(next: Draft) {
    setDraft(next);
    setPicked("SKILL.md");
    setProblems([]);
  }

  async function importFolder(files: File[]) {
    if (!draft || !files.length) return;
    await work(async () => {
      if (
        files.length > MAX_SKILL_FILES ||
        files.some(({ size }) => size > MAX_SKILL_FILE_BYTES) ||
        files.reduce((sum, { size }) => sum + size, 0) > MAX_SKILL_BYTES
      ) {
        setProblems([
          {
            code: "invalid",
            text: "Choose at most 50 files, up to 200 KB each and 1 MB in total.",
          },
        ]);
        return;
      }
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      let imported: SkillFile[];
      try {
        imported = await Promise.all(
          files.map(async (item) => ({
            path: item.webkitRelativePath.split("/").slice(1).join("/"),
            text: decoder.decode(await item.arrayBuffer()),
          })),
        );
      } catch {
        setProblems([{ code: "invalid", text: "Could not read the folder as UTF-8 text." }]);
        return;
      }
      const result = readSkill(imported);
      if (!result.ok) setProblems(result.problems);
      else open({ ...draft, files: result.value.files });
    });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || busy) return;
    await work(async () => {
      const result = await client.call("skill.save", draft);
      if (!result.ok) setProblems(result.problems);
      else setDraft(undefined);
    });
  }

  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <button type="button" className="btn text-sm" onClick={onBack}>
            Agents
          </button>
          <span>/</span>
          <span className="font-semibold">Skills</span>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-bold tracking-tight">Skills</h1>
          <button
            type="button"
            className="btn btn-primary min-h-[44px]"
            disabled={busy || !!draft || !!deleting}
            onClick={() => open(blank())}
          >
            Add skill
          </button>
        </div>
        {problems.length ? <ProblemsList problems={problems} /> : null}
        {draft ? (
          <form onSubmit={save} className="card p-4 space-y-3">
            <h2 className="font-semibold">{draft.id ? "Edit skill" : "Add skill"}</h2>
            <label className="block text-sm">
              Choose a skill folder
              <input
                className="block max-w-full mt-1"
                type="file"
                ref={(input) => {
                  if (input) input.webkitdirectory = true;
                }}
                disabled={busy}
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  void importFolder(files);
                }}
              />
            </label>
            <div>
              <label className="block text-sm" htmlFor="skill-file">
                File
              </label>
              <select
                id="skill-file"
                className="input block w-full mt-1"
                value={picked}
                disabled={busy}
                onChange={(event) => setPicked(event.target.value)}
              >
                {draft.files.map(({ path }) => (
                  <option key={path} value={path}>
                    {showHiddenChars(path)}
                  </option>
                ))}
              </select>
            </div>
            <label className="block text-sm">
              {showHiddenChars(picked)}
              <textarea
                className="input block w-full font-mono mt-1"
                rows={12}
                disabled={busy}
                spellCheck={false}
                value={file?.text ?? ""}
                onChange={(event) => {
                  const text = event.target.value;
                  setDraft({
                    ...draft,
                    files: draft.files.map((entry) =>
                      entry.path === picked ? { path: picked, text } : entry,
                    ),
                  });
                }}
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <button type="submit" className="btn btn-primary min-h-[44px]" disabled={busy}>
                Save skill
              </button>
              <button
                type="button"
                className="btn min-h-[44px]"
                disabled={busy}
                onClick={() => {
                  setDraft(undefined);
                  setProblems([]);
                }}
              >
                Cancel
              </button>
              {picked !== "SKILL.md" ? (
                <button
                  type="button"
                  className="btn min-h-[44px]"
                  disabled={busy}
                  onClick={() => {
                    setDraft({
                      ...draft,
                      files: draft.files.filter(({ path }) => path !== picked),
                    });
                    setPicked("SKILL.md");
                  }}
                >
                  Remove file
                </button>
              ) : null}
            </div>
          </form>
        ) : null}
        {deleting ? (
          <div className="card p-4 space-y-3" role="alertdialog" aria-label="Delete skill">
            <p>Delete {deleting.name}?</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn btn-danger min-h-[44px]"
                disabled={busy}
                onClick={() =>
                  void work(async () => {
                    const result = await client.call("skill.delete", { id: deleting.id });
                    if (result.ok) setDeleting(undefined);
                    else setProblems(result.problems);
                  })
                }
              >
                Delete skill
              </button>
              <button
                type="button"
                className="btn min-h-[44px]"
                disabled={busy}
                onClick={() => {
                  setDeleting(undefined);
                  setProblems([]);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}
        {skills.is === "failed" ? (
          <ProblemsList problems={skills.problems} title="Could not load skills" />
        ) : null}
        {skills.is === "loading" ? <p>Loading skills…</p> : null}
        {skills.is === "ready" && !skills.value.length && !draft ? <p>No skills yet.</p> : null}
        {skills.is === "ready"
          ? skills.value.map((skill) => (
              <section key={skill.id} className="card p-4 space-y-2" aria-label={skill.name}>
                <div className="flex flex-wrap items-baseline gap-2">
                  <h2 className="font-semibold break-all">{skill.name}</h2>
                  <span className="text-sm" style={{ color: "var(--muted)" }}>
                    {skill.on ? "On" : "Off"}
                  </span>
                </div>
                <p className="text-sm whitespace-pre-wrap break-words">
                  {showHiddenChars(skill.description)}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn min-h-[44px]"
                    disabled={busy || !!draft || !!deleting}
                    onClick={() =>
                      void work(async () => {
                        const result = await client.call("skill.get", { id: skill.id });
                        if (result.ok)
                          open({
                            id: result.value.id,
                            revision: result.value.revision,
                            files: result.value.files,
                          });
                        else setProblems(result.problems);
                      })
                    }
                  >
                    Open skill
                  </button>
                  <button
                    type="button"
                    className="btn min-h-[44px]"
                    disabled={busy || !!draft || !!deleting}
                    onClick={() =>
                      void work(async () => {
                        const result = await client.call("skill.switch", {
                          id: skill.id,
                          on: !skill.on,
                        });
                        if (!result.ok) setProblems(result.problems);
                      })
                    }
                  >
                    {skill.on ? "Turn off" : "Turn on"}
                  </button>
                  <button
                    type="button"
                    className="btn min-h-[44px]"
                    disabled={busy || !!draft || !!deleting}
                    onClick={() => {
                      setDeleting(skill);
                      setProblems([]);
                    }}
                  >
                    Delete
                  </button>
                </div>
              </section>
            ))
          : null}
      </div>
    </PageShell>
  );
}
