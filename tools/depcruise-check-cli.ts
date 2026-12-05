import { fileURLToPath } from "node:url";
import { main } from "./depcruise-check.ts";

/** Entry point, kept apart from `depcruise-check.ts` so that a test importing it never runs it. */
const repoRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
process.exit(await main(repoRoot));
