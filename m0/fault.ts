// M0: a fake provider that always fails in one way, plus invented logins. Used without any network.
import { mkdirSync, writeFileSync } from "fs";
const soon = () => Math.floor(Date.now() / 1000) + 7200;
export const seen: string[] = [];
export function fake(mode: string) { return Bun.serve({ port: 8088, hostname: "127.0.0.1", fetch(q) { const p = new URL(q.url).pathname; seen.push(q.method + " " + p); if (!/messages|responses/.test(p)) return new Response("{}", { status: 404 });
  const r = soon(), j = (status: number, b: any, h = {}) => Response.json(b, { status, headers: h });
  if (mode === "quota") return p.includes("messages") ? j(429, { type: "error", error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit." } }, { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(r), "anthropic-ratelimit-unified-representative-claim": "five_hour", "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": String(r), "anthropic-ratelimit-unified-5h-utilization": "1.0", "x-should-retry": "false" })
    : j(429, { error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_at: r, resets_in_seconds: 7200 } });
  if (mode === "login") return j(401, { type: "error", error: { type: "authentication_error", message: "OAuth token has expired." } });
  if (mode === "busy") return j(p.includes("messages") ? 529 : 503, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
  return j(500, { type: "error", error: { type: "api_error", message: "Internal server error" } }); } }); }
export function logins() { mkdirSync("/home/agent/.claude", { recursive: true }); mkdirSync("/home/agent/.codex", { recursive: true }); const far = Date.now() + 864e5, b = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  writeFileSync("/home/agent/.claude/.credentials.json", JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-fake", refreshToken: "sk-ant-ort01-fake", expiresAt: far, scopes: ["user:inference", "user:profile"], subscriptionType: "pro" } }));
  const t = `${b({ alg: "none" })}.${b({ email: "x@example.com", exp: soon() + 86400, "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: "fake", chatgpt_user_id: "fake" } })}.x`;
  writeFileSync("/home/agent/.codex/auth.json", JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: t, access_token: t, refresh_token: "fake", account_id: "fake" }, last_refresh: new Date().toISOString() })); }
