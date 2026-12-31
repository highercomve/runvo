import {
  BODY_READS,
  type ChatFile,
  CSRF_HEADER,
  chatFilePath,
  OPERATION_HEADER,
  type Operations,
  pathOf,
  READS,
} from "@runvo/api";
import { type Action, type FileId, type Result, refuse } from "@runvo/core";
import type { Calls, Platform } from "./interfaces";

const WAITS = [500, 1000, 2000, 4000];
const BEFORE_SIGN_IN: Action[] = ["person.sign_in", "person.set_up"];

const unreachable = () =>
  refuse("unavailable", "Can't reach the server. Check your connection and try again.");

/**
 * The key of the CLI, if there is one. Browsers use their cookie and the CSRF value of `person.me`.
 */
export type Proof = { key?: string; csrf?: string };

export const headersOf = (proof: Proof): Record<string, string> =>
  proof.key ? { authorization: `Bearer ${proof.key}` } : {};

const isResult = <T>(value: unknown): value is Result<T> =>
  typeof value === "object" && value !== null && "ok" in value && typeof value.ok === "boolean";

function answerOf<T>(body: string): Result<T> | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return isResult<T>(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function makeCalls(server: string, platform: Platform, proof: Proof, signedOut: () => void) {
  /**
   * Writes without a sure answer yet. Asking again for the same thing uses the same id, so it
   * counts once.
   */
  const open = new Map<string, { id: string; answer?: Promise<unknown> }>();
  const pause = (ms: number) => new Promise<void>((done) => platform.after(ms, done));
  /** Goes up with each person who leaves. */
  let left = 0;

  /**
   * `as` is another proof than the client's own while a key is tried: what the server says about it
   * changes nothing.
   */
  async function once<A extends Action>(
    action: A,
    input: Operations[A]["in"],
    id: string,
    as = proof,
    again = false,
    operation?: { confirm?: string; prepare?: object },
  ): Promise<Result<Operations[A]["out"]> | undefined> {
    const reads = READS.includes(action);
    const headers = headersOf(as);
    let csrf: string | undefined;
    const hasBody = !!operation || !reads || BODY_READS.includes(action);
    if (operation) headers[OPERATION_HEADER] = "1";
    if (hasBody) headers["content-type"] = "application/json";
    if (!reads && !as.key && !BEFORE_SIGN_IN.includes(action)) {
      if (!proof.csrf) {
        const me = await once("person.me", {}, "");
        if (!me?.ok) return me;
        proof.csrf = me.value.csrf;
      }
      csrf = proof.csrf;
      headers[CSRF_HEADER] = csrf;
    }
    const path = server + pathOf(action);
    try {
      const reply = !hasBody
        ? await platform.request(`${path}?input=${encodeURIComponent(JSON.stringify(input))}`, {
            method: "GET",
            headers,
          })
        : await platform.request(path, {
            method: "POST",
            headers,
            body: JSON.stringify({
              input: operation?.prepare ?? input,
              request: id,
              confirm: operation?.confirm,
            }),
          });
      const answer = answerOf<Operations[A]["out"]>(reply.body);
      // Something in between answered, not the server: as good as lost.
      if (!answer)
        return reply.status >= 500
          ? undefined
          : refuse("unavailable", "The server's answer can't be read.");
      const code = answer.ok || as !== proof ? undefined : answer.problems[0]?.code;
      if (code === "signed_out" || code === "not_allowed") proof.csrf = undefined;
      if (code === "signed_out") signedOut();
      // Another sign-in, in another tab, made a new CSRF value: the same write once more.
      if (code === "not_allowed" && csrf && !again) {
        const me = await once("person.me", {}, "");
        if (me?.ok && me.value.csrf !== csrf) {
          proof.csrf = me.value.csrf;
          return once(action, input, id, as, true, operation);
        }
      }
      return answer;
    } catch {
      return undefined;
    }
  }

  async function send<A extends Action>(
    action: A,
    input: Operations[A]["in"],
    id: string,
    as = proof,
    operation?: { confirm?: string; prepare?: object },
  ) {
    const mine = left;
    for (let tries = 0; ; tries++) {
      // A write of a person who has left is not sent for the next one.
      if (id && left !== mine) return refuse("signed_out", "You were signed out.");
      const answer = await once(action, input, id, as, false, operation);
      const wait = WAITS[tries];
      if (answer || wait === undefined) return answer;
      await pause(wait);
    }
  }

  const call: Calls["call"] = async <A extends Action>(
    action: A,
    input: Operations[A]["in"],
    request?: string,
    operation?: { confirm?: string; prepare?: object },
  ) => {
    if (action === "chat.secret_give" || action === "chat.secret_answer")
      return (await once(action, input, request ?? platform.newId(), proof, true)) ?? unreachable();
    if (operation)
      return (
        (await send(action, input, request ?? platform.newId(), proof, operation)) ?? unreachable()
      );
    if (READS.includes(action)) return (await send(action, input, "")) ?? unreachable();
    if (request !== undefined) return (await send(action, input, request)) ?? unreachable();
    const name = JSON.stringify([action, input]);
    const write = open.get(name) ?? { id: platform.newId() };
    open.set(name, write);
    write.answer ??= send(action, input, write.id).then((answer) => {
      write.answer = undefined;
      if (answer && open.get(name) === write) open.delete(name);
      return answer ?? unreachable();
    });
    // The same name means the same action, so the same type of answer.
    return write.answer as Promise<Result<Operations[A]["out"]>>;
  };

  /** The bytes of an attachment, with the proof of a write. */
  async function upload(
    file: FileId,
    send: (path: string, headers: Record<string, string>) => Promise<{ body: string }>,
    again = false,
  ): Promise<Result<ChatFile>> {
    if (proof.key) {
      const reply = await send(server + chatFilePath(file), headersOf(proof)).catch(
        () => undefined,
      );
      return (reply && answerOf<ChatFile>(reply.body)) ?? unreachable();
    }
    if (!proof.csrf) {
      const me = await once("person.me", {}, "");
      if (!me?.ok) return me ?? unreachable();
      proof.csrf = me.value.csrf;
    }
    const { csrf } = proof;
    const reply = await send(server + chatFilePath(file), {
      ...headersOf(proof),
      [CSRF_HEADER]: csrf,
    }).catch(() => undefined);
    const answer = reply && answerOf<ChatFile>(reply.body);
    if (!answer) return refuse("unavailable", "The upload broke off. Try again.");
    const code = answer.ok ? undefined : answer.problems[0]?.code;
    if (code === "signed_out") signedOut();
    if (code !== "not_allowed" || again) return answer;
    proof.csrf = undefined;
    return upload(file, send, true);
  }
  const tryKey = async (key: string) => (await send("person.me", {}, "", { key })) ?? unreachable();
  /** Nobody is signed in any more: no open write is taken up again. */
  const forget = () => {
    left++;
    open.clear();
  };
  return { call, once, upload, tryKey, forget };
}
