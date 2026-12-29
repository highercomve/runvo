import type { GitLabCodeHost } from "@runvo/ports";

async function jsonObject(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return {};
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  for (;;) {
    const piece = await reader.read();
    if (piece.done) break;
    bytes += piece.value.length;
    if (bytes > 2 * 1024 * 1024) {
      await reader.cancel();
      return {};
    }
    body += decoder.decode(piece.value, { stream: true });
  }
  const value: unknown = JSON.parse(body + decoder.decode());
  return value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}

export const gitlabCodeHost: GitLabCodeHost = {
  connect(address, token, unavailable) {
    const signal = AbortSignal.timeout(10_000);
    async function request(path: string, body?: object) {
      let status = 0;
      try {
        const response = await fetch(address + path, {
          headers: { Accept: "application/json", ...(token && { "PRIVATE-TOKEN": token }), ...(body && { "Content-Type": "application/json" }) },
          redirect: "error",
          signal,
          ...(body && { method: "POST", body: JSON.stringify(body) }),
        });
        status = response.status;
        if (status === 429 || status >= 500) unavailable?.();
        return { status, data: await jsonObject(response) };
      } catch {
        if (!status || (status >= 200 && status < 300)) unavailable?.();
        return { status, data: {} };
      }
    }
    return {
      get: request,
      async graphql(query, variables) {
        return (await request("/api/graphql", { query, variables })).data;
      },
    };
  },
};
