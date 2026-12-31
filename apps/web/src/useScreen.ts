import type { Loaded, Watched } from "@runvo/client";
import type { Screen } from "@runvo/screens";
import { useEffect, useState } from "react";

export function useWatched<T>(watched: Watched<T>): T {
  const [value, setValue] = useState<T>(() => watched.now());
  useEffect(() => {
    setValue(watched.now());
    return watched.changed(() => setValue(watched.now()));
  }, [watched]);
  return value;
}

export function useWatch<T>(
  open: () => (Watched<Loaded<T>> & { close(): void }) | undefined,
  deps: readonly unknown[],
): Loaded<T> {
  const [value, setValue] = useState<Loaded<T>>({ is: "loading" });
  useEffect(() => {
    const view = open();
    setValue(view?.now() ?? { is: "loading" });
    if (!view) return;
    const stop = view.changed(() => setValue(view.now()));
    return () => {
      stop();
      view.close();
    };
    // biome-ignore lint/correctness/useExhaustiveDependencies: callers pass explicit factory deps.
  }, deps);
  return value;
}

export function useScreen<S extends Screen<unknown>>(
  open: () => S,
  deps: readonly unknown[],
): { screen: S | undefined; state: ReturnType<S["now"]> | undefined } {
  const [entry, setEntry] = useState<{ screen: S; state: ReturnType<S["now"]> } | undefined>(
    undefined,
  );

  useEffect(() => {
    const next = open();
    const read = () => next.now() as ReturnType<S["now"]>;
    setEntry({ screen: next, state: read() });
    const stop = next.changed(() => setEntry({ screen: next, state: read() }));
    return () => {
      stop();
      next.close();
    };
    // biome-ignore lint/correctness/useExhaustiveDependencies: callers pass explicit factory deps.
  }, deps);

  return { screen: entry?.screen, state: entry?.state };
}
