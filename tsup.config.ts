import { cosyteTsup } from "@cosyte/tsup-config";

/**
 * tsup build for @cosyte/ncpdp: dual ESM + CJS + `.d.ts` from the shared @cosyte/tsup-config standard
 * (ES2023, Node platform, `.mjs`/`.cjs` out-extensions). Matches the `exports` map in package.json.
 * `fast-check`, the optional peer of `/arbitraries`, stays external: only that entry imports it.
 */
export default cosyteTsup({
  entry: [
    "src/index.ts",
    "src/telecom/index.ts",
    "src/script/index.ts",
    "src/common/index.ts",
    "src/profiles/index.ts",
    "src/arbitraries/index.ts",
  ],
  external: ["fast-check"],
});
