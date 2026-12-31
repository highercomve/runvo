import { exactJson } from "@runvo/core";
import { type GitLabCodeHost, responseObject } from "@runvo/ports";

export const gitlabHeaders = (token?: string) => ({
  Accept: "application/json",
  ...(token && { "PRIVATE-TOKEN": token }),
});

export const gitlabCodeHost: GitLabCodeHost = {
  connect(address, token, unavailable) {
    const signal = AbortSignal.timeout(10_000);
    async function request(path: string, body?: object) {
      let status = 0;
      try {
        const response = await fetch(address + path, {
          headers: { ...gitlabHeaders(token), ...(body && { "Content-Type": "application/json" }) },
          redirect: "error",
          signal,
          ...(body && { method: "POST", body: JSON.stringify(body) }),
        });
        status = response.status;
        if (status === 429 || status >= 500) unavailable?.();
        return { status, data: await responseObject(response, exactJson) };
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
