import type { Client } from "@runvo/client";
import type { ModelList } from "@runvo/core";
import { type AgentsScreen, showHiddenChars } from "@runvo/screens";
import { useLayoutEffect, useRef } from "react";
import { ProblemsList } from "./components";
import { ModelLevels, ModelLimit } from "./ModelLevels";

type State = ReturnType<AgentsScreen["now"]>;
type Props = { client: Client; screen: AgentsScreen; state: State };

function ListCard({
  client,
  screen,
  state,
  list,
  afterDelete,
}: Props & { list?: ModelList; afterDelete?: () => void }) {
  const name = list?.name;
  const card = state.listCards.get(name);
  const edit = card?.edit;
  const busy = Boolean(card?.busy);
  const title = list ? showHiddenChars(list.name) : "New model list";
  const agents = state.agents.is === "ready" ? state.agents.value : [];
  const heading = useRef<HTMLHeadingElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const deleteCanceled = useRef(false);
  const previous = useRef<string>(list ? "view" : "");
  const mode = edit ? "edit" : card?.confirming ? "delete" : "view";
  useLayoutEffect(() => {
    const before = previous.current;
    if (before === mode) return;
    previous.current = mode;
    if (mode === "view" && before === "delete" && !deleteCanceled.current) return;
    deleteCanceled.current = false;
    const next =
      mode === "edit"
        ? (input.current ?? heading.current)
        : mode === "delete"
          ? cancelDelete.current
          : before === "delete"
            ? deleteButton.current
            : editButton.current;
    next?.focus();
  }, [mode]);

  return (
    <section className="card p-4 space-y-3 min-w-0" aria-label={title}>
      <h3 ref={heading} tabIndex={-1} className="font-semibold text-base break-words">
        {title}
      </h3>
      {edit ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void screen.saveList(name);
          }}
        >
          <fieldset disabled={busy} className="min-w-0 space-y-2">
            {list ? (
              <p className="text-sm">
                A pipeline uses the new list after you save the pipeline again.
              </p>
            ) : (
              <label className="block space-y-1 text-sm">
                <span>Name</span>
                <input
                  ref={input}
                  className="input w-full"
                  value={edit.name}
                  required
                  onChange={(event) => screen.changeList(name, { name: event.target.value })}
                />
              </label>
            )}
            <p className="text-sm">Choices in the same level are equally good.</p>
            <ModelLevels
              client={client}
              catalog={state}
              levels={edit.levels}
              agents={agents}
              onChange={(levels) => screen.changeList(name, { levels })}
            />
            <ModelLimit
              value={edit.onLimit}
              onChange={(onLimit) => screen.changeList(name, { onLimit })}
            />
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <button
              className="btn btn-primary min-h-[44px]"
              type="submit"
              aria-disabled={busy}
              disabled={!edit.levels.length || !edit.name.trim()}
            >
              Save list
            </button>
            <button
              className="btn min-h-[44px]"
              type="button"
              disabled={busy}
              onClick={() => screen.closeList(name)}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : list ? (
        <>
          <ModelLevels
            client={client}
            levels={list.levels.filter((level) => level.length)}
            agents={agents}
          />
          <p className="text-sm">
            {list.onLimit === "next"
              ? "Start the step again with the next model when the limit is reached."
              : "Wait for the reset when the limit is reached."}
          </p>
          {card?.confirming ? <p role="status">Delete {title}?</p> : null}
          <div className="flex flex-wrap gap-2">
            {card?.confirming ? (
              <>
                <button
                  ref={cancelDelete}
                  className="btn min-h-[44px]"
                  type="button"
                  aria-disabled={busy}
                  onClick={() => {
                    if (busy) return;
                    deleteCanceled.current = true;
                    screen.closeList(name);
                  }}
                >
                  Cancel
                </button>
                <button
                  className="btn btn-danger min-h-[44px]"
                  type="button"
                  aria-disabled={busy}
                  onClick={async () => {
                    if (await screen.deleteList(list.name)) afterDelete?.();
                  }}
                >
                  Delete list
                </button>
              </>
            ) : (
              <>
                <button
                  ref={editButton}
                  className="btn min-h-[44px]"
                  type="button"
                  onClick={() => screen.editList(list)}
                >
                  Edit
                </button>
                <button
                  ref={deleteButton}
                  className="btn min-h-[44px]"
                  type="button"
                  onClick={() => screen.confirmListDelete(list.name)}
                >
                  Delete
                </button>
              </>
            )}
          </div>
        </>
      ) : null}
      {card?.problems?.length ? <ProblemsList problems={card.problems} /> : null}
    </section>
  );
}

export function ModelListsSection({ client, screen, state }: Props) {
  const { lists } = state;
  const adding = state.listCards.has(undefined);
  const addButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const wasAdding = useRef(false);
  useLayoutEffect(() => {
    if (wasAdding.current && !adding) addButton.current?.focus();
    wasAdding.current = adding;
  }, [adding]);
  return (
    <section className="space-y-3" aria-labelledby="model-lists-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 ref={heading} tabIndex={-1} id="model-lists-heading" className="text-lg font-bold">
          Model lists
        </h2>
        {!adding ? (
          <button
            ref={addButton}
            className="btn min-h-[44px]"
            type="button"
            onClick={() => screen.editList()}
          >
            Add model list
          </button>
        ) : null}
      </div>
      {adding ? <ListCard client={client} screen={screen} state={state} /> : null}
      {lists.is === "loading" ? <p role="status">Loading model lists…</p> : null}
      {lists.is === "failed" ? (
        <ProblemsList problems={lists.problems} title="Could not load model lists" />
      ) : null}
      {lists.is === "ready"
        ? lists.value.map((list) => (
            <ListCard
              key={list.name}
              client={client}
              screen={screen}
              state={state}
              list={list}
              afterDelete={() => (addButton.current ?? heading.current)?.focus()}
            />
          ))
        : null}
    </section>
  );
}
