import { credentialInText, withoutCredentials } from "@runvo/core";

export function secretInDraft(text: string) {
  const found = credentialInText(text);
  if (!found) return;
  const start = text.indexOf(found);
  return {
    value: found.replace(/^password[ \t]*:[ \t]*/i, ""),
    text: text.slice(0, start) + text.slice(start + found.length),
  };
}

export const draftWithoutSecrets = withoutCredentials;
