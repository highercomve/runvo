import { type ChatFile, chatFilePath } from "@runvo/api";
import { visibleName } from "@runvo/core";
import { type BoxFile, formatBytes, showHiddenChars } from "@runvo/screens";
import { useEffect, useRef, useState } from "react";

const PATHS = {
  key: "M12.5 15.5a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM11 12 20.5 2.5M16.5 6.5l3 3M19 4l2.5 2.5",
  attach:
    "M21 11.5 12.5 20a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.5 8.5a1.8 1.8 0 0 1-2.6-2.6l7.8-7.8",
  camera: "M4 8h3l2-3h6l2 3h3v11H4zM12 10.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
  send: "M12 19V5M5.5 11.5 12 5l6.5 6.5",
  stop: "M7 7h10v10H7z",
  file: "M6 3h8l4 4v14H6zM14 3v4h4",
  rename: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
  delete: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10.5 11v5M13.5 11v5",
  close: "M6 6l12 12M18 6 6 18",
};

/** Whatever holds it gives it its name. */
export const Icon = ({ name }: { name: keyof typeof PATHS }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 24 24"
    className="chat-icon"
    fill={name === "stop" ? "currentColor" : "none"}
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d={PATHS[name]} />
  </svg>
);

/** The picture as it is on this device, while the server doesn't have it yet. */
function LocalPicture({ bytes }: { bytes: unknown }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!(bytes instanceof Blob)) return;
    const made = URL.createObjectURL(bytes);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [bytes]);
  return url ? <img className="chat-thumb" src={url} alt="" /> : <Icon name="file" />;
}

export function BoxFiles({
  files,
  again,
  drop,
}: {
  files: BoxFile[];
  again(key: string): void;
  drop(key: string): void;
}) {
  if (!files.length) return null;
  return (
    <ul className="chat-cards" aria-label="Attachments">
      {files.map(({ key, id, name, size, picture, bytes, state, sent, problem, again: canTry }) => {
        const shown = visibleName(name);
        return (
          <li key={key} className="chat-card" data-state={state}>
            {picture && bytes ? (
              <LocalPicture bytes={bytes} />
            ) : picture && id && state === "ready" ? (
              <img className="chat-thumb" src={chatFilePath(id)} alt="" />
            ) : (
              <Icon name="file" />
            )}
            <div className="min-w-0">
              <p className="chat-file-name">{shown}</p>
              {state === "sending" ? (
                <progress aria-label={`Sending ${shown}`} max={Math.max(size, 1)} value={sent} />
              ) : (
                <p className="text-xs text-[var(--muted)]">{formatBytes(size)}</p>
              )}
              {problem ? (
                <p role="alert" className="text-xs text-[var(--bad)]">
                  {showHiddenChars(problem)}
                </p>
              ) : null}
              {canTry ? (
                <button
                  type="button"
                  className="chat-link"
                  aria-label={`Try again: ${shown}`}
                  onClick={() => again(key)}
                >
                  Try again
                </button>
              ) : null}
            </div>
            <button
              type="button"
              className="chat-round"
              aria-label={`Remove ${shown}`}
              title="Remove"
              onClick={() => drop(key)}
            >
              <Icon name="close" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Viewer({ file, onClose }: { file: ChatFile; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  const name = visibleName(file.name);
  return (
    <dialog ref={dialog} className="chat-viewer" aria-label={name} onClose={onClose}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="chat-file-name mr-auto">{name}</p>
        <a className="btn min-h-11" href={chatFilePath(file.id)} download={file.name}>
          Download
        </a>
        <button type="button" className="btn min-h-11" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </div>
      <img src={chatFilePath(file.id)} alt={name} />
    </dialog>
  );
}

/** The attachments of a message. The server never lets a browser run one. */
export function MessageFiles({ files }: { files?: ChatFile[] }) {
  const [open, setOpen] = useState<ChatFile>();
  if (!files?.length) return null;
  return (
    <ul className="chat-files" aria-label="Attachments">
      {files.map((file) => {
        const name = visibleName(file.name);
        if (file.missing)
          return (
            <li key={file.id} className="text-xs">
              {name} is missing: the restored backup didn't have it.
            </li>
          );
        return (
          <li key={file.id} className="min-w-0">
            {file.picture ? (
              <button
                type="button"
                className="chat-picture"
                aria-label={`Open ${name}`}
                onClick={() => setOpen(file)}
              >
                <img loading="lazy" src={chatFilePath(file.id)} alt={name} />
              </button>
            ) : (
              <a className="chat-file" href={chatFilePath(file.id)} download={file.name}>
                <Icon name="file" />
                <span className="chat-file-name">{name}</span>
                <span className="text-xs">{formatBytes(file.size)}</span>
              </a>
            )}
          </li>
        );
      })}
      {open ? (
        <li>
          <Viewer file={open} onClose={() => setOpen(undefined)} />
        </li>
      ) : null}
    </ul>
  );
}
