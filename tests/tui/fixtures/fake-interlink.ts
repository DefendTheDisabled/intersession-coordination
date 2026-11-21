// A stand-in for Interlink's oc-interlink-v2.ts `instance-address` in binding tests. The answer is read from
// `answer.json` beside this file, written by the test: { class, home, pid, driver } for the home it classifies.
import { readFileSync } from "node:fs"
import { join } from "node:path"
const argv = process.argv.slice(2), value = (flag: string) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] ?? "" : ""
const a = JSON.parse(readFileSync(join(import.meta.dir, "answer.json"), "utf8"))
const base = { owner: null, nativeID: "native_a", instanceId: "inst_a", generation: "gen_a", registrationFile: a.registrationFile, url: "http://127.0.0.1:28920/" }
if (argv[0] !== "instance-address") { process.stdout.write(JSON.stringify({ error: "unexpected command" })); process.exit(1) }
if (value("--service-file")) process.stdout.write(JSON.stringify({ ...base, class: "external-service", ...(a.class === "shared" ? {} : { home: a.home }) }))
else process.stdout.write(JSON.stringify({ ...base, class: a.class, home: value("--home"), process: { pid: a.pid }, ...(a.driver ? { driver: a.driver } : {}) }))
