/**
 * Stands in for a part that isn't built yet: any use of it says so. The task that builds the part
 * replaces it.
 */
export const notBuilt = <T extends object>(what: string): T =>
  new Proxy({} as T, {
    get(_, name) {
      if (name === "then" || typeof name === "symbol") return undefined;
      return () => {
        throw new Error(`${what}.${name} isn't built yet`);
      };
    },
  });
