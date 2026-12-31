import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

function values(path: string, opaque: boolean): string[] {
  try {
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(file);
      if (!info.isFile() || info.nlink !== 1 || info.size > 1_048_576) return [];
      const data = Buffer.alloc(info.size + 1);
      const length = readSync(file, data);
      if (length !== info.size) return [];
      const strings = (value: unknown, secret = false): string[] => {
        if (typeof value === "string") return secret && value ? [value] : [];
        if (!value || typeof value !== "object") return [];
        return Object.entries(value).flatMap(([name, item]) =>
          strings(item, secret || /token|secret|password|api.?key/i.test(name)),
        );
      };
      const text = data.toString("utf8", 0, length).trim();
      try {
        return strings(JSON.parse(text), opaque).filter(Boolean);
      } catch {
        return opaque && text
          ? [
              text,
              ...text
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean),
            ]
          : [];
      }
    } finally {
      closeSync(file);
    }
  } catch {
    return [];
  }
}

export function maskCredentials(paths: string[], opaque = false) {
  const read = () => paths.flatMap((path) => values(path, opaque));
  const known = new Set(read());
  return () => {
    for (const value of read()) known.add(value);
    const forms = [
      ...new Set([...known].flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])),
    ].sort((a, b) => b.length - a.length);
    const pattern = forms.length
      ? new RegExp(forms.map((value) => RegExp.escape(value)).join("|"), "g")
      : undefined;
    const hide = (value: unknown): unknown => {
      if (!pattern) return value;
      if (typeof value === "string") return value.replace(pattern, "***");
      if (Array.isArray(value)) return value.map(hide);
      if (value && typeof value === "object")
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [key.replace(pattern, "***"), hide(item)]),
        );
      return value;
    };

    /** For a text that is still being written: its end may be the beginning of a credential. */
    const unfinished = (value: string): string => {
      for (
        let from = Math.max(0, value.length - (forms[0]?.length ?? 0));
        from < value.length;
        from++
      ) {
        const end = value.slice(from);
        if (forms.some((form) => form.startsWith(end))) return unfinished(value.slice(0, from));
      }
      return pattern ? value.replace(pattern, "***") : value;
    };
    return {
      unfinished,
      text: (value: string) => (pattern ? value.replace(pattern, "***") : value),
      hide,
    };
  };
}
