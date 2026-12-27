export const examples = [
  {
    name: "Hello",
    about: "One script step that prints a line.",
    yaml: `version: 1
name: Hello
inputs:
  who:
    type: string
    default: world
steps:
  - id: greet
    type: script
    image: alpine:3.22
    env:
      WHO: \${{ inputs.who }}
    run: echo "Hello $WHO"
`,
  },
  {
    name: "Checks side by side",
    about: "Two checks run at the same time, then a last step.",
    yaml: `version: 1
name: Checks side by side
steps:
  - id: checks
    parallel:
      - id: files
        type: script
        image: alpine:3.22
        run: ls -la
      - id: disk
        type: script
        image: alpine:3.22
        run: df -h
  - id: done
    type: script
    image: alpine:3.22
    run: echo "All checks passed"
`,
  },
];
