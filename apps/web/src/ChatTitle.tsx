import { chatTitle } from "@runvo/screens";
import { useState } from "react";
import { Icon } from "./ChatFiles";

export function ChatTitle({
  title,
  rename,
}: {
  title: string;
  rename(title: string): Promise<boolean>;
}) {
  const [next, setNext] = useState<string>();
  if (next === undefined)
    return (
      <>
        <h2 className="font-semibold min-w-0 mr-auto wrap-anywhere">{chatTitle(title)}</h2>
        <button
          type="button"
          className="chat-round"
          aria-label="Rename"
          title="Rename"
          onClick={() => setNext(title)}
        >
          <Icon name="rename" />
        </button>
      </>
    );
  return (
    <form
      className="flex flex-wrap gap-2 min-w-0 mr-auto"
      onSubmit={(event) => {
        event.preventDefault();
        if (next.trim()) void rename(next).then((done) => done && setNext(undefined));
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") setNext(undefined);
      }}
    >
      <input
        className="input min-h-11 chat-title"
        aria-label="Title"
        maxLength={200}
        value={next}
        // biome-ignore lint/a11y/noAutofocus: the person has just asked to change it.
        autoFocus
        onChange={(event) => setNext(event.target.value)}
      />
      <button type="submit" className="btn btn-primary min-h-11" disabled={!next.trim()}>
        Save
      </button>
      <button type="button" className="btn min-h-11" onClick={() => setNext(undefined)}>
        Cancel
      </button>
    </form>
  );
}
