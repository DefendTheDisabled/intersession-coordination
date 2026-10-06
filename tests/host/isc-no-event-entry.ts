/**
 * T15 undo-control instrument: the converted ISC plugin with its `event` hook removed, so
 * `/undo`'s message.removed never clears the announced set. Same code otherwise. The path
 * of the plugin module under test is taken from T15_ISC_PLUGIN_INDEX.
 */
import { pathToFileURL } from "node:url";

const target = process.env.T15_ISC_PLUGIN_INDEX;
if (!target) throw new Error("T15_ISC_PLUGIN_INDEX is not set");
const { iscPlugin } = (await import(pathToFileURL(target).href)) as { iscPlugin: (input: unknown) => Promise<Record<string, unknown>> };

export default async (input: unknown): Promise<Record<string, unknown>> => {
  const hooks = await iscPlugin(input);
  delete hooks.event;
  return hooks;
};
