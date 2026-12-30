import { compileSecretMask, secretForms } from "@runvo/core";
import type { Mask } from "@runvo/ports";

export function makeMask(values: string[]): Mask {
  const parts = (value: unknown): string[] => {
    if (typeof value === "string" || typeof value === "number") return [String(value)];
    return value && typeof value === "object" ? Object.values(value).flatMap(parts) : [];
  };
  return compileSecretMask(
    secretForms(
      values.flatMap((value) => {
        if (!/^\s*[{[]/.test(value)) return [value];
        try {
          return [value, ...parts(JSON.parse(value))];
        } catch {
          return [value];
        }
      }),
    ),
  );
}
