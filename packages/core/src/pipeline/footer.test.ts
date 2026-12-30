import { expect, test } from "bun:test";
import { DEFAULT_FOOTER, footerLine, stepFooter, validFooter } from "./footer";

test("a footer is one visible line with a Runvo label and run placeholder", () => {
  expect(validFooter(DEFAULT_FOOTER.template)).toBe(true);
  expect(validFooter("Runvo {run}" + "é".repeat(189))).toBe(true);
  for (const template of [
    "Runvo",
    "{run}",
    "Runvo {run}" + "x".repeat(190),
    ...["\n", "\r", "\t", "\u2028", "\u202e", "\u200b", "\u034f", "\ufe0f", "\u00a0", "\u2800"].map(
      (char) => `Runvo ${char}{run}`,
    ),
  ]) {
    expect(validFooter(template)).toBe(false);
  }
});

test("preview and step output substitute names without mentions, links, HTML, or new lines", () => {
  const names = {
    pipeline: "@someone\n[site](https://example.com) <b>\u202e {run}",
    step: "`build-check`",
    run: "01900000-0000-7000-8000-000000000001",
  };
  const line = `Written by Runvo · ＠someone ［site］（https：／／example．com） ＜b＞  ｛run｝ · step ｀build-check｀ · run ${names.run}`;
  expect(footerLine(DEFAULT_FOOTER.template, names)).toBe(line);
  expect(stepFooter(undefined, names)).toBeUndefined();
  expect(stepFooter(DEFAULT_FOOTER, names)).toBeUndefined();
  const footer = stepFooter({ ...DEFAULT_FOOTER, comments: true }, names);
  expect(footer).toMatchObject({ line, comments: true, descriptions: false });
});

test("the preview and posted line keep HTML-like templates visible and defuse automatic references in names", () => {
  const template = "<!-- Runvo {pipeline} {step} {run} -->";
  const names = {
    pipeline: "GH-26 fix",
    step: "aa218f56b14c9653891f9e74264a383fa43fefbd",
    run: "01900000-0000-7000-8000-000000000001",
  };
  const line = `＜！-- Runvo GH－26 fix ａa218f56b14c9653891f9e74264a383fa43fefbd ${names.run} --＞`;
  expect(footerLine(template, names)).toBe(line);
  expect(stepFooter({ template, comments: true, descriptions: false }, names)?.line).toBe(line);
});
