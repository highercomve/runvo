import { expect, test } from "bun:test";
import { failureText } from "../index";

const reason = "exit code 1";

test("the words of a script stand for its exit code", () => {
  expect(failureText({ reason, words: "main moved during the validation." })).toBe(
    "“main moved during the validation.”",
  );
  expect(failureText({ reason })).toBe(reason);
  expect(failureText({})).toBeUndefined();
});

test("a script's words never look like a reason of Runvo", () => {
  for (const said of [
    "timeout",
    "It ran out of memory.",
    "The step's files are missing.",
    "You signed out of Claude.",
    "The sign-in wait expired.",
  ])
    expect(failureText({ reason, words: said })).not.toBe(failureText({ reason: said }));
});
