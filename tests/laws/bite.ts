#!/usr/bin/env bun
// lawgate asks here whether a law can fail at all: with its name in LAWGATE_BITE, a broken case must be rejected.
// Whether the laws hold is the work of laws.test.ts; without a law's name there is nothing to do.
import { LAWS } from "./laws";

const name = process.env.LAWGATE_BITE ?? "";
const wrong = await LAWS[name]?.broken();
if (wrong) {
  console.log(wrong);
  console.log(`lawgate: rejects ${name}`);
  process.exit(1);
}
