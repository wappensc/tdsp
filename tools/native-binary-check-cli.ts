import { fileURLToPath } from "node:url";
import { main } from "./native-binary-check.ts";

/** Entry point, kept apart from `native-binary-check.ts` so that a test importing it never runs it. */
const repoRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
process.exit(main(repoRoot));
