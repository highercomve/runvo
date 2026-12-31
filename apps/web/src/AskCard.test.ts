import { expect, test } from "bun:test";
import { fakeClient, sampleId } from "@runvo/fakes";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AskCard } from "./AskCard";
import { browserDevice } from "./device";

test("the card of a question shows the name of its step once", () => {
  // The server saves the step's name as the title too.
  const ask = {
    id: sampleId<"ask">(1),
    step: "review",
    kind: "question" as const,
    title: "review",
    text: "Which target?",
    basis: "b1",
  };
  const html = renderToStaticMarkup(
    createElement(AskCard, { client: fakeClient({}), device: browserDevice, ask }),
  );
  expect(html.match(/>review</g)).toHaveLength(1);
});

test("the card says which run asks, where it isn't on that run's own page", () => {
  const ask = {
    id: sampleId<"ask">(1),
    run: sampleId<"run">(2),
    runName: "#56 Desktop app\u202e",
    step: "review",
    kind: "question" as const,
    title: "review",
    text: "Which target?",
    basis: "b1",
  };
  const html = (onOpenRun?: () => void) =>
    renderToStaticMarkup(
      createElement(AskCard, {
        client: fakeClient({}),
        device: browserDevice,
        ask,
        ...(onOpenRun && { onOpenRun }),
      }),
    );
  expect(html(() => {})).toContain("#56 Desktop app[U+202E]");
  expect(html()).not.toContain("#56");
});
