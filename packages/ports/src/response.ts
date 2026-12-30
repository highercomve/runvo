/** The JSON object in an answer of an outside service, at most 2 MB. Empty for everything else. */
export async function responseObject(
  response: Response,
  parse: (text: string) => unknown = JSON.parse,
): Promise<Record<string, unknown>> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return {};
  }
  const reader = response.body.getReader();
  let bytes = 0;
  let body = "";
  const decode = new TextDecoder("utf-8", { fatal: true });
  for (;;) {
    const piece = await reader.read();
    if (piece.done) {
      const value: unknown = parse(body + decode.decode());
      return typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};
    }
    bytes += piece.value.length;
    if (bytes > 2 * 1024 * 1024) {
      await reader.cancel();
      return {};
    }
    body += decode.decode(piece.value, { stream: true });
  }
}
