/** CP-int-002 §8.2–8.3. TEST ONLY: loopback, scripted, every model body retained.
 * Derived from opencode-pr's tui-harness/fake-provider.ts (Partner-Opus) and
 * v2-c1011/fake-provider.ts. A controller plan avoids timing-dependent tool loops.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const port = Number(process.argv[2]), out = process.argv[3]!;
if (!port || !out) throw new Error("usage: fake-provider.ts PORT CAPTURES");
mkdirSync(out, { recursive: true });
type Call = { name: string; args: Record<string, unknown> };
type Plan = { label?: string; calls?: Call[]; block?: number[]; compaction?: "success" | "invalid" };
let plan: Plan = {}, primary = 0, sequence = 0;
const blocked = new Map<number, () => void>();
const text = (m: any): string => typeof m?.content === "string" ? m.content :
  Array.isArray(m?.content) ? m.content.map((p: any) => p.text ?? "").join("\n") : "";
const summary = "## Objective\n- Exercise ISC in a private host.\n## Requirements\n- Synthetic data only.\n## Decisions\n- Continue the scripted walk.\n## Work State\n### Completed\n- Earlier exchanges.\n### Active\n- ISC host qualification.\n### Blocked\n- (none)\n## Next Move\n1. Continue.\n## Relevant Files\n- (none)\n## Important Context\n- No real accounts or data.\n";
Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 255, async fetch(request) {
  const url = new URL(request.url);
  if (url.pathname === "/__plan" && request.method === "POST") {
    plan = await request.json() as Plan; primary = 0;
    return Response.json({ ok: true });
  }
  if (url.pathname === "/__state") return Response.json({ primary, sequence, blocked: [...blocked.keys()] });
  if (url.pathname === "/__release" && request.method === "POST") {
    for (const release of blocked.values()) release(); blocked.clear();
    return Response.json({ ok: true });
  }
  if (!url.pathname.endsWith("/chat/completions")) return Response.json({ object: "list", data: [] });
  const raw = await request.text(), body = JSON.parse(raw), id = ++sequence;
  writeFileSync(join(out, `req-${String(id).padStart(3, "0")}.json`), raw);
  const messages: any[] = body.messages ?? [];
  const tools: string[] = (body.tools ?? []).map((t: any) => t.function?.name).filter(Boolean);
  const system = messages.filter((m) => m.role === "system").map(text).join("\n");
  const title = tools.length === 0 && /title generator|Generate a brief title/i.test(system);
  const compaction = messages.some((m) => text(m).includes("Do not include the <template> tags"));
  const step = !title && !compaction ? ++primary : 0;
  const wanted = step ? plan.calls?.[step - 1] : undefined;
  const offered = wanted && (tools.find((t) => t === wanted.name) ?? tools.find((t) => t.endsWith(`_${wanted.name}`)));
  const kind = title ? "title" : compaction ? "compaction" : wanted ? "tool-calls" : "text";
  appendFileSync(join(out, "index.jsonl"), JSON.stringify({ id, at: new Date().toISOString(), label: plan.label,
    primary: step, kind, tools, wanted, offered }) + "\n");
  if (step && plan.block?.includes(step)) await new Promise<void>((resolve) => blocked.set(id, resolve));
  const reply = title ? "ISC host walk" : compaction ? plan.compaction === "invalid" ? "not a conforming summary" : summary :
    wanted && !offered ? `MISSING TOOL ${wanted.name}` : `fake reply ${id}`;
  const calls = wanted && offered ? [{ index: 0, id: `call_isc_${id}`, type: "function",
    function: { name: offered, arguments: JSON.stringify(wanted.args) } }] : [];
  const created = Math.floor(Date.now() / 1000), finish = calls.length ? "tool_calls" : "stop";
  const usage = { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 };
  if (!body.stream) return Response.json({ id: `chatcmpl-isc-${id}`, object: "chat.completion", created, model: body.model,
    choices: [{ index: 0, message: calls.length ? { role: "assistant", content: null, tool_calls: calls } : { role: "assistant", content: reply }, finish_reason: finish }], usage });
  const chunk = (delta: unknown, reason: string | null) => `data: ${JSON.stringify({ id: `chatcmpl-isc-${id}`,
    object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
  const stream = (calls.length ? chunk({ role: "assistant", content: null, tool_calls: calls }, null) :
    chunk({ role: "assistant", content: "" }, null) + chunk({ content: reply }, null)) + chunk({}, finish) +
    `data: ${JSON.stringify({ id: `chatcmpl-isc-${id}`, object: "chat.completion.chunk", created, model: body.model, choices: [], usage })}\n\ndata: [DONE]\n\n`;
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
} });
console.log(`ISC fake provider ready ${port}`);
