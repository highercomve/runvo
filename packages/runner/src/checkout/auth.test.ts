import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SAFE_GIT_ENV, sourceCheckScript } from "./command";

test("Git uses askpass for a private repository token on a local server", async () => {
  const token = "local-only-token-42";
  const seen: string[] = [];
  const directory = mkdtempSync(join(tmpdir(), "runvo-private-git-"));
  const key = join(directory, "key.pem");
  const cert = join(directory, "cert.pem");
  const made = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    {
      stdio: "ignore",
    },
  );
  if (made.status !== 0) throw new Error("Could not make a local test certificate.");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: readFileSync(key), cert: readFileSync(cert) },
    fetch(request) {
      const auth = request.headers.get("authorization");
      if (auth) seen.push(auth);
      return new Response("", {
        status: auth ? 404 : 401,
        headers: auth ? {} : { "WWW-Authenticate": 'Basic realm="test"' },
      });
    },
  });
  try {
    const child = Bun.spawn(["/bin/sh", "-e", "-c", sourceCheckScript()], {
      env: {
        ...process.env,
        ...SAFE_GIT_ENV,
        RUNVO_GIT_URL: `https://127.0.0.1:${server.port}/repo.git`,
        RUNVO_GIT_REF: "main",
        RUNVO_GIT_TOKEN: token,
        GIT_SSL_NO_VERIFY: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code).not.toBe(0);
    expect(seen).toContain(`Basic ${Buffer.from(`oauth2:${token}`).toString("base64")}`);
    expect(stdout + stderr).not.toContain(token);
    expect(existsSync("/tmp/runvo-askpass")).toBe(false);
  } finally {
    server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
});
