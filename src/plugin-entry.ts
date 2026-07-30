/**
 * ISC plugin entry point.
 *
 * OpenCode iterates every export of this module and calls each as a Plugin, so this
 * file MUST export only the plugin function. `satisfies Plugin` gives compile-time
 * API-drift detection against the SDK without widening the exported type — but note
 * §8.1: a type assertion is not compatibility evidence. The pinned-host contract is
 * established by integration tests, not by this line.
 */
import type { Plugin } from "@opencode-ai/plugin";
import { iscPlugin } from "./plugin/index.js";

export default iscPlugin as unknown as Plugin;
