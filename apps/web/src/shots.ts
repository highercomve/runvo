import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Where the page tests put their pictures, to be looked at afterwards. */
export const shots = process.env.RUNVO_SHOTS ?? join(tmpdir(), "runvo-shots");
mkdirSync(shots, { recursive: true });
