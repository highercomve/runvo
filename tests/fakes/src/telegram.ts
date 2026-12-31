type Wire = { update_id: number; message?: object; callback_query?: object };
type Keyboard = { inline_keyboard: { text: string; callback_data: string }[][] };

export type TelegramSend = {
  text: string;
  chat_id: string;
  message_id?: number;
  reply_markup: Keyboard;
  link_preview_options: { is_disabled: boolean };
  protect_content?: boolean;
  parse_mode?: string;
};

export function fakeTelegram() {
  let update = 1;
  let message = 10;
  let deliver = () => {};
  let pollError = 0;
  let testError = 0;
  let sendError: number | "offline" | "timeout" | "reset" | "proxy" | "lost response" = 0;
  let holdSend = false;
  let retryAfter = 0;
  let sentCount = 0;
  let emptyPoll = false;
  const queued: Wire[] = [];
  const polled: (number | undefined)[] = [];
  const sendTimes: number[] = [];
  const sent: (TelegramSend & { id: number })[] = [];
  const edited: TelegramSend[] = [];
  const feedback: { callback_query_id: string; text: string }[] = [];
  const methods: string[] = [];
  /** Which bot each call was for. */
  const tokens: string[] = [];
  const user = (account: number, username: string, firstName: string) => ({
    id: account,
    username,
    first_name: firstName,
    is_bot: false,
  });
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const no = (status: number) =>
    Response.json(
      {
        ok: false,
        error_code: status,
        ...(retryAfter > 0 && { parameters: { retry_after: retryAfter } }),
      },
      { status },
    );

  const add = (wire: Omit<Wire, "update_id">) => {
    const remote = update++;
    queued.push({ update_id: remote, ...wire });
    deliver();
    return remote;
  };
  return {
    sent,
    edited,
    feedback,
    polled,
    methods,
    tokens,
    sendTimes,
    holdSend: () => {
      holdSend = true;
    },
    pollError: (status: number) => {
      pollError = status;
      deliver();
    },
    testError: (status: number) => {
      testError = status;
    },
    sendError: (status: typeof sendError, wait = 0) => {
      sendError = status;
      retryAfter = wait;
    },
    idle() {
      emptyPoll = true;
      deliver();
    },
    text(
      text: string,
      {
        account = 41,
        name = "Sam",
        username = "sam",
        type = "private",
        replyTo,
      }: {
        account?: number;
        name?: string;
        username?: string;
        type?: string;
        replyTo?: number;
      } = {},
    ) {
      const original = sent.find(({ id }) => id === replyTo);
      const quoted =
        replyTo === undefined
          ? undefined
          : {
              message_id: replyTo,
              ...(original && { text: original.text, from: { is_bot: true } }),
            };
      return add({
        message: {
          message_id: message++,
          from: user(account, username, name),
          chat: { id: account, type },
          text,
          ...(quoted && { reply_to_message: quoted }),
        },
      });
    },
    tap(data: string, { account = 41, message: source = 11, type = "private" } = {}) {
      return add({
        callback_query: {
          id: String(update),
          data,
          from: user(account, "sam", "Sam"),
          message: { message_id: source, chat: { id: account, type } },
        },
      });
    },
    async fetch(url: string, init: RequestInit, now = Date.now()): Promise<Response> {
      const [method = "", bot = ""] = new URL(url).pathname.split("/").reverse();
      methods.push(method);
      tokens.push(bot.replace(/^bot/, ""));
      const body = JSON.parse(String(init.body));
      switch (method) {
        case "getMe":
          return testError
            ? no(testError)
            : ok({ id: 1234, is_bot: true, username: "runvo_test_bot" });
        case "deleteWebhook":
          return ok(true);
        case "getUpdates": {
          const offset = body.offset as number | undefined;
          polled.push(offset);
          while (queued[0] && offset !== undefined && queued[0].update_id < offset) queued.shift();
          return new Promise((done) => {
            function answer() {
              if (!pollError && !queued.length && !emptyPoll) return;
              init.signal?.removeEventListener("abort", abort);
              deliver = () => {};
              emptyPoll = false;
              done(pollError ? no(pollError) : ok(queued));
            }

            function abort() {
              deliver = () => {};
              done(no(503));
            }
            init.signal?.addEventListener("abort", abort, { once: true });
            deliver = answer;
            answer();
          });
        }
        case "sendMessage": {
          sendTimes.push(now);
          if (holdSend) {
            holdSend = false;
            return new Promise((done) =>
              init.signal?.addEventListener("abort", () => done(no(503)), { once: true }),
            );
          }
          if (sendError === "offline")
            throw Object.assign(new Error("Offline"), { code: "ENETUNREACH" });
          if (sendError === "timeout") throw new DOMException("Timed out", "TimeoutError");
          if (sendError === "reset")
            throw Object.assign(new Error("Reset"), { code: "ECONNRESET" });
          if (sendError === "proxy") return new Response("Bad gateway", { status: 502 });
          if (typeof sendError === "number" && sendError) return no(sendError);
          sent.push({ ...body, id: ++sentCount + 1000 });
          if (sendError === "lost response") throw new DOMException("Timed out", "TimeoutError");
          return ok({ message_id: sentCount + 1000 });
        }
        case "editMessageText":
          edited.push(body);
          return ok({ message_id: body.message_id });
        case "answerCallbackQuery":
          feedback.push(body);
          return ok(true);
        default:
          return no(404);
      }
    },
  };
}
