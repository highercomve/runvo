import {
  type About,
  aboutText,
  commitLink,
  DIFFERS,
  differingParts,
  PARTS,
  type Part,
  toldText,
  unknownDate,
  unknownUpdate,
} from "@runvo/api";
import type { Client } from "@runvo/client";
import { shortCommit, type Told, versionText } from "@runvo/core";
import { type Device, showHiddenChars } from "@runvo/screens";
import { type ReactNode, useState } from "react";
import { PageShell, ProblemsList } from "./components";
import { useWatch } from "./useScreen";

const NAMES = { server: "Server", runner: "Runner", proxy: "Proxy" };

const date = (time: string | number) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(time),
  );

export function AboutPage({
  client,
  device,
  onHome,
}: {
  client: Client;
  device: Device;
  onHome: () => void;
}) {
  const view = useWatch(() => client.watch("system.about", { wait: false }), [client]);
  return (
    <PageShell onHome={onHome} breadcrumbs={<span>/ About</span>}>
      <div className="max-w-3xl space-y-4">
        <h1 className="text-2xl font-bold">About</h1>
        {view.is === "loading" ? (
          <p role="status">Asking for the versions…</p>
        ) : view.is === "failed" ? (
          <ProblemsList problems={view.problems} />
        ) : (
          <Versions about={view.value} device={device} />
        )}
      </div>
    </PageShell>
  );
}

function Versions({ about, device }: { about: About; device: Device }) {
  const [message, setMessage] = useState("");
  const [byHand, setByHand] = useState(false);
  const { desktopApp } = device;
  const text = aboutText(about, { shareable: true, desktop: desktopApp }).join("\n");
  const differing = differingParts(about);
  // Three cards with the same facts say less than one line.
  const same = !differing.length && PARTS.every((name) => !("unknown" in about.parts[name]));
  async function copy() {
    try {
      await device.copy(text);
      setMessage("Copied.");
      setByHand(false);
    } catch {
      setMessage("This browser didn't allow copying. Copy the text below.");
      setByHand(true);
    }
  }

  const told = (items: { name: string; version: Told }[]) =>
    items.map(({ name, version }) => (
      <Row key={name} name={name}>
        {toldText(version)}
      </Row>
    ));
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn min-h-11" onClick={() => void copy()}>
          Copy
        </button>
        <span role="status">{message}</span>
      </div>
      <p className="text-sm" style={{ color: "var(--muted)" }}>
        For a bug report. Only versions are copied, no names, addresses or accounts.
      </p>
      {byHand && (
        <textarea
          className="textarea w-full font-mono text-sm"
          aria-label="Versions as text"
          readOnly
          rows={10}
          value={text}
          onFocus={(event) => event.target.select()}
        />
      )}
      <Group title="Runvo">
        <BuildRows part={{ ...about.parts.server, updatedAt: about.updatedAt }} />
        {same && <Row name="Parts">Server, runner and proxy all run this version.</Row>}
        {desktopApp && <Row name="Desktop app">{desktopApp}</Row>}
      </Group>
      {(same ? [] : PARTS).map((name) => (
        <Group key={name} title={NAMES[name]}>
          {differing.includes(name) && (
            <p className="font-semibold" style={{ color: "var(--bad)" }}>
              {NAMES[name]} {DIFFERS}.
            </p>
          )}
          <BuildRows part={about.parts[name]} />
        </Group>
      ))}
      <Group title="Database">
        <Row name="Schema">{about.schema}</Row>
      </Group>
      <Group title="Agents">{told(about.agents)}</Group>
      <Group title="Tools">
        {[...about.tools, ...about.added].map(({ name, image, version }) => (
          <Row key={name} name={name}>
            {toldText(version)}
            <br />
            {image ? showHiddenChars(image) : "Image unknown"}
          </Row>
        ))}
      </Group>
      <Group title="Underneath">{told(about.underneath)}</Group>
    </>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="card p-4 space-y-2" aria-label={title}>
      <h2 className="font-bold">{title}</h2>
      <div className="space-y-2 text-sm">{children}</div>
    </section>
  );
}

function Row({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="grid sm:grid-cols-[10rem_1fr] sm:gap-3">
      <span style={{ color: "var(--muted)" }}>{name}</span>
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

function BuildRows({ part }: { part: Part }) {
  if ("unknown" in part)
    return (
      <>
        <Row name="Version">{toldText(part)}</Row>
        <Row name="Commit">{toldText(part)}</Row>
        <Row name="Commit date">{toldText(part)}</Row>
        <Row name="Last updated">{toldText(part)}</Row>
      </>
    );
  return (
    <>
      <Row name="Version">{versionText(part)}</Row>
      <Row name="Commit">
        {part.commit ? (
          <a
            className="underline inline-block py-1"
            href={commitLink(part.commit)}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Commit ${shortCommit(part.commit)} on GitHub`}
          >
            {shortCommit(part.commit)}
          </a>
        ) : (
          "unknown: git didn't know it when this was built"
        )}
        {part.modified && " (modified)"}
      </Row>
      <Row name="Commit date">{part.date ? date(part.date) : unknownDate}</Row>
      <Row name="Last updated">
        {part.updatedAt === undefined ? unknownUpdate : date(part.updatedAt)}
      </Row>
    </>
  );
}
