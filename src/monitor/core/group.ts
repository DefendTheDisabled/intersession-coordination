import { type Crossing, type ProcessFact, type RunLabels, type Source, type Unowned } from "./facts.js";

export interface ProcessSample extends ProcessFact {
  parent: number;
  bytes: number;
  labels: RunLabels | Unowned;
}
export interface Run { labels: RunLabels | Unowned; members: ProcessSample[] }

/** Keep this policy in step with helper.cs; both run the same fixture snapshots. */
export function group(processes: ProcessSample[]): Run[] {
  const byPID = new Map(processes.map((p) => [p.pid, p]));
  const known = new Map<ProcessSample, RunLabels | Unowned>();
  const runs = new Map<string, Run>();
  for (const p of processes) {
    const path = new Set<ProcessSample>();
    let at = p;
    while (at.labels === "unlabelled" && !known.has(at)) {
      path.add(at);
      const parent = byPID.get(at.parent);
      if (!parent || path.has(parent) || BigInt(parent.start) > BigInt(at.start)) break;
      at = parent;
    }
    const inherited = known.get(at) ?? at.labels;
    for (const hop of path) known.set(hop, typeof inherited === "string" ? "unlabelled" : inherited);
    const labels = known.get(p) ?? p.labels;
    const key = typeof labels === "string" ? `process:${p.pid}:${p.start}` : `run:${labels.home}:${labels.session}:${labels.rawCommand}`;
    const run = runs.get(key) ?? { labels, members: [] };
    run.members.push(p);
    runs.set(key, run);
  }
  return [...runs.values()];
}

export function crossings(runs: Run[], source: Exclude<Source, "wsl">, line: number, available: number): Crossing[] {
  return runs.flatMap(({ labels, members }): Crossing[] => {
    const bytes = members.reduce((sum, p) => sum + p.bytes, 0);
    if (bytes <= line || !Number.isSafeInteger(bytes)) return [];
    const processes = members.toSorted((a, b) => b.bytes - a.bytes || a.pid - b.pid).slice(0, 3)
      .map(({ pid, start, name }) => ({ pid, start, name }));
    return [{ source, bytes, line, available, processes,
      ...(typeof labels === "string" ? { reason: labels }
        : { owner: { home: labels.home, session: labels.session, command: labels.command } }) }];
  });
}
