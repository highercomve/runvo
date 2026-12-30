import browser from "./try-app.yml.txt" with { type: "text" };

const expression = (span: string) => `\${{ ${span} }}`;

export function tryApp(maker: string, app?: { start: string; address: string }) {
  const start = app?.start ?? expression("inputs.start");
  const address = app?.address ?? expression("inputs.address");
  return `  - id: browser-walk
    type: agent
    ${maker}
    workspace: read_only
    timeout: 10m
    max_tool_calls: 30
    interactive: false
    continue_on_error: true
    prompt: |
      Read the repository and plan a browser walk that tests the changed behavior. Use stand-in data only.
      Return one to six actions in order. An action can open a local path, click a named button and check for visible text. The next step will execute the walk with Playwright at phone and desktop widths.
      Definition: ${expression(app ? "steps.fetch.output.definition" : "inputs.definition")}
    output_schema:
      type: object
      required: [actions]
      additionalProperties: false
      properties:
        actions:
          type: array
          items:
            type: object
            required: [expect]
            additionalProperties: false
            properties:
              path: { type: string }
              button: { type: string }
              expect: { type: string }
${browser.replace(JSON.stringify(expression("inputs.start")), () => JSON.stringify(start)).replace(JSON.stringify(expression("inputs.address")), () => JSON.stringify(address))}
  - id: browser-result
    type: script
    image: node:24
    workspace: none
    continue_on_error: ${Boolean(app)}
    env: { STATUS: "${expression("steps.browser-proof.status")}", FINE: "${expression("steps.browser-proof.output.fine")}" }
    run: test "$STATUS" = succeeded && test "$FINE" = true`;
}
