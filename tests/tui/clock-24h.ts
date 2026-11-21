// Imported by each console test: the 24-hour OpenCode clock setting, so fixed times read the same whatever this machine's
// locale says. Tests of the 12-hour form and of the locale fallback set and restore it.
import { setClockSource } from "../../src/tui/core/model.ts"

setClockSource(() => "24h")
