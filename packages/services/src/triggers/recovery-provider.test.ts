import { expect, test } from "bun:test";
import { recoveryProvider } from "./recovery-provider";

test("webhook history keeps the exact digits of numbers in a delivery and its payload", async () => {
  const detail =
    '{"id":3862332101400000041,"request":{"payload":{"issue":{"id":1000000000000000001},"value":1.1234567890123456789,"safe":42}}}';
  const provider = recoveryProvider(
    async () => new Response(detail),
    "github",
    "",
    () => {},
    () => 0,
    () => {},
  );
  expect(
    (
      await provider.request(
        "https://api.github.com/repos/team/repo/hooks/8/deliveries/3862332101400000041",
      )
    ).data,
  ).toEqual({
    id: "3862332101400000041",
    request: {
      payload: { issue: { id: "1000000000000000001" }, value: "1.1234567890123456789", safe: 42 },
    },
  });
});

test("a delivery detail whose body was cut off is available for the resend fallback", async () => {
  const provider = recoveryProvider(
    async () =>
      new Response(
        new ReadableStream({ pull: (stream) => stream.error(new Error("Connection closed.")) }),
      ),
    "github",
    "",
    () => {},
    () => 0,
    () => {},
  );
  const detail = await provider.request(
    "https://api.github.com/repos/team/repo/hooks/8/deliveries/3862332101400000041",
    "GET",
    true,
  );
  expect(detail).toMatchObject({ status: 200, data: undefined });
});
