import { expect, test } from "bun:test";
import { draftWithoutSecrets, secretInDraft } from "./chatSecrets";

test("recognized tokens and private keys move out of the message without deleting the surrounding words", () => {
  const body = "1234567890abcdefghij";
  for (const value of [
    ...["ghp_", "github_pat_", "glpat-", "sk-", "xoxb-"].map((prefix) => prefix + body),
    "AKIA" + "A123".repeat(4),
    `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`,
  ]) {
    const text = `Before\n${value}\nAfter`;
    expect(secretInDraft(text)?.value === value).toBe(true);
    expect(secretInDraft(text)?.text).toBe("Before\n\nAfter");
    expect(draftWithoutSecrets(text)).toBe("Before\n\nAfter");
  }
  expect(secretInDraft("password: example phrase\nAfter")).toEqual({
    value: "example phrase",
    text: "\nAfter",
  });
  expect(secretInDraft("passwords can be changed")).toBeUndefined();
});
