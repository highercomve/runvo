import { CSRF_HEADER, type Operations, pathOf, READS } from "@runvo/api";
import { type Action, type Result, refuse } from "@runvo/core";
import type { Calls, Platform } from "./interfaces";

const WAITS = [500, 1000, 2000, 4000];
const BEFORE_SIGN_IN: Action[] = ["person.sign_in", "person.set_up"];
const unreachable = () => refuse("unavailable", "Can't reach the server. Check your connection and try again.");

/** The key of the CLI, if there is one. Browsers use their cookie and the CSRF value of `person.me`. */
export type Proof = { key?: string; csrf?: string };

export const headersOf = (proof: Proof): Record<string, string> => (proof.key ? { authorization: `Bearer ${proof.key}` } : {});

const isResult = <T>(value: unknown): value is Result<T> => typeof value === "object" && value !== null && "ok" in value && typeof value.ok === "boolean";
function answerOf<T>(body: string): Result<T> | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return isResult<T>(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function makeCalls(server: string, platform: Platform, proof: Proof, signedOut: () => void) {
  /** Writes without a sure answer yet. Asking again for the same thing uses the same id, so it counts once. */
  const open = new Map<string, { id: string; answer?: Promise<unknown> }>();
  const pause = (ms: number) => new Promise<void>((done) => platform.after(ms, done));

  async function once<A extends Action>(action: A, input: Operations[A]["in"], id: string): Promise<Result<Operations[A]["out"]> | undefined> {
    const reads = READS.includes(action);
    const headers = headersOf(proof);
    if (!reads) headers["content-type"] = "application/json";
    if (!reads && !proof.key && !BEFORE_SIGN_IN.includes(action)) {
      if (!proof.csrf) {
        const me = await once("person.me", {}, "");
        if (!me?.ok) return me;
        proof.csrf = me.value.csrf;
      }
      headers[CSRF_HEADER] = proof.csrf;
    }
    const path = server + pathOf(action);
    try {
      const reply = reads
        ? await platform.request(`${path}?input=${encodeURIComponent(JSON.stringify(input))}`, { method: "GET", headers })
        : await platform.request(path, { method: "POST", headers, body: JSON.stringify({ input, request: id }) });
      const answer = answerOf<Operations[A]["out"]>(reply.body);
      // Something in between answered, not the server: as good as lost.
      if (!answer) return reply.status >= 500 ? undefined : refuse("unavailable", "The server's answer can't be read.");
      const code = answer.ok ? undefined : answer.problems[0]?.code;
      if (code === "signed_out" || code === "not_allowed") proof.csrf = undefined;
      if (code === "signed_out") signedOut();
      return answer;
    } catch {
      return undefined;
    }
  }

  async function send<A extends Action>(action: A, input: Operations[A]["in"], id: string) {
    for (const wait of WAITS) {
      const answer = await once(action, input, id);
      if (answer) return answer;
      await pause(wait);
    }
    return once(action, input, id);
  }

  const call: Calls["call"] = async <A extends Action>(action: A, input: Operations[A]["in"]) => {
    if (READS.includes(action)) return (await send(action, input, "")) ?? unreachable();
    const name = JSON.stringify([action, input]);
    const write = open.get(name) ?? { id: platform.newId() };
    open.set(name, write);
    write.answer ??= send(action, input, write.id).then((answer) => {
      write.answer = undefined;
      if (answer) open.delete(name);
      return answer ?? unreachable();
    });
    // The same name means the same action, so the same type of answer.
    return write.answer as Promise<Result<Operations[A]["out"]>>;
  };
  return { call, once };
}
