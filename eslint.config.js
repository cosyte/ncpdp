import cosyte from "@cosyte/eslint-config";

// The shared CI, release and mutation workflows check their tooling out inside the workspace for
// the length of a job. Those checkouts are another repository's files, never linted here.
const toolingCheckouts = [
  ".cosyte-ci-tooling/**",
  ".cosyte-mutation-tooling/**",
  ".cosyte-release-tooling/**",
];

// The shared defaults plus `examples/`, so the runnable examples are linted with the same
// type-checked rules as the source they demonstrate.
const files = ["src/**/*.ts", "test/**/*.ts", "scripts/**/*.ts", "examples/**/*.ts", "*.config.ts"];

export default [
  ...cosyte(import.meta.dirname, { files, ignores: toolingCheckouts }),
  // An example is a program a reader runs, and printing what it did is its job.
  {
    files: ["examples/**/*.ts"],
    rules: {
      "no-console": "off",
    },
  },
];
