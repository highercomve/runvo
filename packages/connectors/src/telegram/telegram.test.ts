import { expect, test } from "bun:test";
import { telegramConnect } from "./index";

test("Telegram sends plain text, disables previews and clears buttons on edit", async () => {
  const seen: unknown[] = [];
  const bot = telegramConnect(async (_url, request) => {
    seen.push(JSON.parse(String(request.body)));
    return Response.json({ ok: true, result: { message_id: 1 } });
  })("fixture");
  const text = "**plain** <b>text</b>";
  expect(await bot.send("41", text, [{ id: "a", label: "Choose" }], true)).toEqual({
    ok: true,
    value: 1,
  });
  expect(await bot.send("41", text, [], false)).toEqual({ ok: true, value: 1 });
  expect(await bot.update("41", 1, "Closed", [])).toEqual({ ok: true, value: true });
  expect(seen).toEqual([
    {
      chat_id: "41",
      text,
      link_preview_options: { is_disabled: true },
      protect_content: true,
      reply_markup: { inline_keyboard: [[{ text: "Choose", callback_data: "a" }]] },
    },
    {
      chat_id: "41",
      text,
      link_preview_options: { is_disabled: true },
      protect_content: false,
      reply_markup: { inline_keyboard: [] },
    },
    {
      chat_id: "41",
      text: "Closed",
      message_id: 1,
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [] },
    },
  ]);
});

test("a transport exception or response containing the URL is never returned", async () => {
  const bot = telegramConnect(async (url) => {
    throw new Error(url);
  })("fixture");
  expect(await bot.getMe()).toEqual({ ok: false, status: 0 });
  const rejected = telegramConnect(async (url) =>
    Response.json({ ok: false, error_code: 401, description: url }, { status: 401 }),
  )("fixture");
  expect(await rejected.getMe()).toEqual({ ok: false, status: 401 });
});
