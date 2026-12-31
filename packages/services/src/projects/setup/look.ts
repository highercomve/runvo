import type { SetupSuggestion } from "@runvo/api";
import { ok, refuse } from "@runvo/core";
import { githubApi } from "../../triggers/github-provider";
import { record } from "../../triggers/provider";

const check = (command: string) => [{ name: "test", command }];

export function suggestSetup(names: string[], manifest: unknown): SetupSuggestion {
  const files = new Set(names);
  const scripts = record(record(manifest).scripts);
  const has = (...options: string[]) => options.some((name) => files.has(name));
  if (has("bun.lock", "bun.lockb"))
    return {
      image: "oven/bun:1",
      install: "bun install --frozen-lockfile",
      checks: check(typeof scripts.test === "string" ? "bun run test" : "bun test"),
    };
  if (has("deno.json", "deno.jsonc", "deno.lock"))
    return { image: "denoland/deno:debian", install: "deno install", checks: check("deno test") };
  if (has("package.json")) {
    const manager = record(manifest).packageManager;
    const hasTests =
      typeof scripts.test === "string" && !scripts.test.includes("no test specified");
    if (has("pnpm-lock.yaml") || (typeof manager === "string" && manager.startsWith("pnpm@"))) {
      return {
        image: "node:24",
        install: has("pnpm-lock.yaml")
          ? "corepack pnpm install --frozen-lockfile"
          : "corepack pnpm install",
        ...(hasTests && { checks: check("corepack pnpm test") }),
      };
    }
    if (has("yarn.lock") || (typeof manager === "string" && manager.startsWith("yarn@"))) {
      const yarn =
        has(".yarnrc.yml") || (typeof manager === "string" && /^yarn@(?!1[.])/.test(manager))
          ? "corepack yarn"
          : "yarn";
      return {
        image: "node:24",
        install: `${yarn} install ${yarn === "yarn" ? "--frozen-lockfile" : "--immutable"}`,
        ...(hasTests && { checks: check(`${yarn} test`) }),
      };
    }
    return {
      image: "node:24",
      install: has("package-lock.json", "npm-shrinkwrap.json") ? "npm ci" : "npm install",
      ...(hasTests && { checks: check("npm test") }),
    };
  }
  if (has("pyproject.toml", "requirements.txt", "setup.py", "Pipfile", "pytest.ini"))
    return {
      image: "python:3.13",
      ...((has("requirements.txt") || has("pytest.ini")) && {
        install: [
          "python -m pip install --target .git/runvo-python",
          ...(has("requirements.txt") ? ["-r requirements.txt"] : []),
          ...(has("pytest.ini") ? ["pytest"] : []),
        ].join(" "),
      }),
      ...(has("pytest.ini") && {
        checks: check(
          'PYTHONPATH="$PWD/.git/runvo-python${PYTHONPATH:+:$PYTHONPATH}" python -m pytest',
        ),
      }),
    };
  if (has("go.mod"))
    return {
      image: "golang:1",
      install: 'GOPATH="$PWD/.git/runvo-go" go mod download',
      checks: check('GOPATH="$PWD/.git/runvo-go" go test ./...'),
    };
  if (has("Cargo.toml"))
    return {
      image: "rust:1",
      install: 'CARGO_HOME="$PWD/.git/runvo-cargo" cargo fetch',
      checks: check('CARGO_HOME="$PWD/.git/runvo-cargo" cargo test'),
    };
  // Zig publishes no image. This is its own package, with the compiler in it.
  if (has("build.zig", "build.zig.zon"))
    return {
      image: "python:3.13",
      install: "python -m pip install --target .git/runvo-python ziglang",
      checks: check('PYTHONPATH="$PWD/.git/runvo-python" python -m ziglang build test'),
    };
  if (has("composer.json"))
    return {
      image: "composer:2",
      install: "composer install",
      ...(has("phpunit.xml", "phpunit.xml.dist") && { checks: check("vendor/bin/phpunit") }),
    };
  if (has("Gemfile"))
    return {
      image: "ruby:3",
      install: 'BUNDLE_PATH="$PWD/.git/runvo-bundle" bundle install',
      ...(has(".rspec") && {
        checks: check('BUNDLE_PATH="$PWD/.git/runvo-bundle" bundle exec rspec'),
      }),
    };
  if (has("pom.xml"))
    return {
      image: "maven:3-eclipse-temurin-21",
      install: 'mvn -Dmaven.repo.local="$PWD/.git/runvo-maven" dependency:go-offline',
      checks: check('mvn -Dmaven.repo.local="$PWD/.git/runvo-maven" test'),
    };
  if (has("build.gradle", "build.gradle.kts"))
    return {
      image: "gradle:8-jdk21",
      checks: check(has("gradlew") ? "./gradlew test" : "gradle test"),
    };
  if (has("Makefile", "makefile", "GNUmakefile"))
    return { image: "gcc:14", checks: [{ name: "build", command: "make" }] };
  return {};
}

export async function lookAtRepository(
  origin: string,
  name: string,
  token?: string,
  branch?: string,
) {
  const endpoint = `${githubApi(origin)}/repos/${name}/contents`;
  const ref = branch ? `?ref=${encodeURIComponent(branch)}` : "";
  const get = async (path: string, accept: string, max: number): Promise<unknown> => {
    const response = await fetch(`${endpoint}${path}${ref}`, {
      headers: { Accept: accept, ...(token && { Authorization: `Bearer ${token}` }) },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok || !response.body)
      throw Error("GitHub did not return the repository contents.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let value = "";
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > max) {
        await reader.cancel();
        throw Error("The file is too large.");
      }
      value += decoder.decode(part.value, { stream: true });
    }
    value += decoder.decode();
    return JSON.parse(value);
  };
  try {
    const tree = await get("", "application/vnd.github+json", 1_000_000);
    if (!Array.isArray(tree)) return refuse("unavailable", "GitHub did not return the top folder.");
    const files = tree.flatMap((entry: unknown) => {
      const file = record(entry);
      return file.type === "file" && typeof file.name === "string" ? [file.name] : [];
    });
    const manifest = files.includes("package.json")
      ? await get("/package.json", "application/vnd.github.raw+json", 65_536).catch(() => undefined)
      : undefined;
    return ok(suggestSetup(files, manifest));
  } catch {
    return refuse(
      "unavailable",
      "GitHub could not read the top folder. Check the connection and its Contents read permission.",
    );
  }
}
