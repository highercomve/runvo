import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Page } from "@playwright/test";

const root = ".runvo-design";
const budget = 7_000_000; // The round's remaining budget is for originals, the manifest and the challenge.
const makers = ["claude", "codex", "agy"] as const;

const areaLabels = {
  hierarchy: "Hierarchy",
  type: "Type",
  consistency: "Consistency",
  layout: "Layout at this width",
  navigation: "Navigation",
  wording: "Wording",
  affordance: "Affordance",
  feedback_states: "Feedback and states",
  contrast_targets: "Contrast and target sizes",
  first_use: "First use",
};

const areas = Object.keys(areaLabels);
const severity = ["high", "medium", "low"] as const;

const verdicts = {
  solved: "Solved",
  unchanged: "Unchanged",
  worse: "Worse",
  not_visible: "Couldn’t assess from the pictures",
};

const blind = "could not see the pictures";
const digest = (word: string) => createHash("sha256").update(word).digest("hex");

type Picture = { file: string; shows: string; width: number; height: number };
type Box = { x: number; y: number; width: number; height: number };

type Finding = {
  number: number;
  maker: string;
  picture: string;
  box: Box;
  problem: string;
  why: string;
  change: string;
  severity: (typeof severity)[number];
};

type Point = {
  id: string;
  findings: Finding[];
  change: string;
  pages: string;
  paths: string[];
  conflict: string;
};

type ComparisonPoint = Pick<Point, "id" | "change" | "pages"> & {
  findings: Pick<Finding, "number" | "picture" | "box">[];
};

type Scores = { overall: number; areas: Record<string, number> };

type Outcome = {
  point: string;
  verdict: string;
  note: string;
  location?: { picture: string; box: Box };
};

type Review =
  | { maker: string; error: string }
  | { maker: string; scores: Scores; keep: string; raises_by_one: string; outcomes: Outcome[] };

type Round = {
  reviews: Review[];
  overall: number | null;
  areas: Record<string, number | null>;
  findings: Finding[];
  missing: { file: string; reason: string }[];
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? { ...value } : {};

function json(value: string | undefined): Record<string, unknown> {
  try {
    return record(JSON.parse(value ?? ""));
  } catch {
    return {};
  }
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const line = (value: unknown, length = 500) =>
  typeof value === "string"
    ? value
        .replace(/[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]+/gu, " ")
        .trim()
        .slice(0, length)
        .replace(/[\uD800-\uDBFF]$/u, "")
    : "";

const score = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= 10;

const average = (numbers: number[]) =>
  numbers.length
    ? Math.round((numbers.reduce((sum, number) => sum + number, 0) * 100) / numbers.length) / 100
    : null;

const safelyNamed = (file: string) =>
  /^\d{2}-[a-z\d-]+-(1440|390)-(dark|light)\.(png|webp)$/.test(file);

// Telegram includes every saved file name in the approval.
const markedName = (phase: string, file: string) => {
  const fields = file.split(".")[0]?.split("-") ?? [];
  return `${phase === "before" ? "r1" : "r2"}-${fields[0]}-${fields.at(-2)}-${fields.at(-1) === "dark" ? "d" : "l"}.webp`;
};

const working = (round: string, file: string) => join(root, round, file);

const output = (value: unknown) =>
  Bun.write(process.env.RUNVO_OUTPUT ?? "/dev/stdout", JSON.stringify(value));

async function shots(
  round: string,
): Promise<{ pictures: Picture[]; missing: { file: string; reason: string }[] }> {
  const manifest = await Bun.file(working(round, "shots.json")).json();
  if (!Array.isArray(manifest.pictures) || !manifest.pictures.length)
    throw new Error("No pictures could be taken.");
  if (manifest.pictures.some(({ file }: Picture) => !safelyNamed(file)))
    throw new Error("The picture list contains an invalid file name.");
  return manifest;
}

function clip(given: unknown, picture: Picture): Box | undefined {
  const { x, y, width, height } = record(given);
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    ![x, y, width, height].every(Number.isSafeInteger)
  )
    return;
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const right = Math.min(picture.width, x + width);
  const bottom = Math.min(picture.height, y + height);
  if (right <= left || bottom <= top) return;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function collect(
  { pictures, missing }: Awaited<ReturnType<typeof shots>>,
  points: ComparisonPoint[],
): Round {
  const findings: Finding[] = [];
  const reviews: Review[] = makers.map((maker) => {
    const answer = json(process.env[maker.toUpperCase()]);
    if (digest(line(answer.word).toUpperCase()) !== process.env.CHALLENGE)
      return { maker, error: blind };
    const areaScores = record(answer.areas);
    if (!score(answer.overall) || !areas.every((area) => score(areaScores[area])))
      return { maker, error: "invalid scores" };
    for (const object of list(answer.findings).slice(0, 12)) {
      const item = record(object);
      const picture = pictures.find(({ file }) => file === item.picture);
      const level = severity.find((value) => value === item.severity);
      const box = picture && clip(item.box, picture);
      const problem = line(item.problem);
      const why = line(item.why);
      const change = line(item.change);
      if (picture && box && level && problem && why && change)
        findings.push({
          maker,
          number: findings.length + 1,
          picture: picture.file,
          box,
          problem,
          why,
          change,
          severity: level,
        });
    }
    const outcomes = points.map(({ id, findings }) => {
      const item = list(answer.outcomes)
        .map(record)
        .find(({ point }) => point === id);
      const note = line(item?.note);
      const evidence = record(item?.box);
      const picture = pictures.find(({ file }) => file === evidence.picture);
      const box = picture && clip(evidence, picture);
      if (!box && !findings.some(({ picture }) => pictures.some(({ file }) => file === picture)))
        return { point: id, verdict: "not_visible", note: "The picture is missing." };
      const verdict =
        Object.keys(verdicts).find((value) => value === item?.verdict) ?? "not_visible";
      return {
        point: id,
        verdict,
        note,
        ...(picture &&
          box &&
          verdict !== "not_visible" && { location: { picture: picture.file, box } }),
      };
    });
    const scores = {
      overall: answer.overall,
      areas: Object.fromEntries(
        areas.flatMap((area) => (score(areaScores[area]) ? [[area, areaScores[area]]] : [])),
      ),
    };
    return {
      maker,
      scores,
      keep: line(answer.keep),
      raises_by_one: line(answer.raises_by_one),
      outcomes,
    };
  });
  const valid = reviews.flatMap((review) => ("scores" in review ? [review.scores] : []));
  return {
    reviews,
    findings,
    missing,
    overall: average(valid.map(({ overall }) => overall)),
    areas: Object.fromEntries(
      areas.map((area) => [area, average(valid.flatMap(({ areas }) => areas[area] ?? []))]),
    ),
  };
}

function plan(round: Round): { points: Point[]; conflicts: Point[] } {
  const used = new Set<number>();
  const points: Point[] = [];
  const submitted = json(process.env.SYNTHESIS);
  if (round.findings.length && !Array.isArray(submitted.groups))
    throw new Error("The synthesis did not return a list of groups.");
  for (const item of list(submitted.groups).map(record)) {
    const numbers = new Set(list(item.findings));
    const findings = round.findings.filter(
      ({ number }) => numbers.has(number) && !used.has(number),
    );
    const change = line(item.change, 150);
    const pages = line(item.pages, 90);
    const conflict = line(item.conflict, 400);
    const paths = list(item.paths).filter(
      (path): path is string =>
        typeof path === "string" &&
        path
          .split("/")
          .every((part) => /^[\w.@+()-]+$/.test(part) && part !== "." && part !== "..") &&
        !/^(?:\.git|\.runvo-design|tests\/design)(?:\/|$)/.test(path) &&
        path !== "plan/pipelines/design.yml",
    );
    if (
      !findings.length ||
      !change ||
      !pages ||
      (!conflict && (!paths.length || paths.length !== list(item.paths).length))
    )
      continue;
    for (const { number } of findings) used.add(number);
    points.push({ id: "", findings, change, pages, conflict, paths: [...new Set(paths)] });
  }
  const makersOf = ({ findings }: Point) => [...new Set(findings.map(({ maker }) => maker))];
  const rank = ({ findings }: Point) =>
    Math.min(...findings.map((finding) => severity.indexOf(finding.severity)));
  const ordered = points.sort(
    (a, b) =>
      Number(makersOf(b).length >= 2) - Number(makersOf(a).length >= 2) || rank(a) - rank(b),
  );
  const eligible = ordered
    .filter(({ conflict }) => !conflict)
    .slice(0, 10)
    .map((point, index) => ({ ...point, id: `D${index + 1}` }));
  return { points: eligible, conflicts: ordered.filter(({ conflict }) => conflict) };
}

const pointsText = (points: Point[], withMakers: boolean) =>
  points
    .map(({ id, change, pages, paths, findings }) => {
      const names = [...new Set(findings.map(({ maker }) => maker))].join(", ");
      return `${id}. ${change} (${withMakers ? `${pages}; ${names}` : pages})${withMakers ? `\nFiles: ${paths.join(", ")}` : ""}`;
    })
    .join("\n");

const reviewerScores = (round: Round) =>
  Object.fromEntries(
    round.reviews.map((review) => [
      review.maker,
      "scores" in review ? `${review.scores.overall}/10` : review.error,
    ]),
  );

const scoresText = (round: Round) =>
  [
    round.overall === null ? "Council: no score" : `Council ${round.overall}/10`,
    ...Object.entries(reviewerScores(round)).map(([maker, score]) => `${maker}: ${score}`),
  ].join(" · ");

function requireReviews(round: Round) {
  if (round.reviews.filter((review) => !("error" in review) || review.error !== blind).length < 2)
    throw new Error(`Fewer than two reviewers saw the pictures: ${blind}.`);
  if (round.reviews.filter((review) => "scores" in review).length < 2)
    throw new Error("Fewer than two reviewers gave valid scores.");
}

function describe(round: Round, phase: "before" | "after") {
  const labeled = (scores: Round["areas"]) =>
    Object.entries(areaLabels)
      .map(([area, label]) => `${label} ${scores[area]}`)
      .join(", ");
  return [
    phase === "before" ? "## Round 1" : "## Round 2",
    "",
    scoresText(round),
    "",
    ...round.reviews.flatMap((review) =>
      "scores" in review
        ? [
            `${review.maker}: ${labeled(review.scores.areas)}`,
            `Keep: ${review.keep}`,
            `One point higher: ${review.raises_by_one}`,
            "",
          ]
        : [],
    ),
    ...(round.overall === null ? [] : [`Area averages: ${labeled(round.areas)}`, ""]),
    ...round.findings.map(
      ({ number, maker, picture, box, problem, why, change, severity }) =>
        `#${number} ${maker} (${severity}) — ${picture} (marked: ${markedName(phase, picture)}) [${box.x}, ${box.y}, ${box.width}, ${box.height}]: ${problem} Why: ${why} Change: ${change}`,
    ),
    "",
    ...round.missing.map(({ file, reason }) => `Missing ${file}: ${reason}`),
    "",
  ].join("\n");
}

async function draw<T>(withPage: (page: Page) => Promise<T>): Promise<T> {
  const browser = await chromium.launch({
    env: { ...process.env, TMPDIR: "/dev/shm" },
    args: ["--disable-dev-shm-usage"],
  });
  try {
    const page = await browser.newPage({ offline: true });
    return await withPage(page);
  } finally {
    await browser.close();
  }
}

async function image(path: string) {
  return `data:image/${path.endsWith(".webp") ? "webp" : "png"};base64,${Buffer.from(await Bun.file(path).arrayBuffer()).toString("base64")}`;
}

async function mark(page: Page, src: string, marks: Finding[]) {
  return page.evaluate(
    async ({ src, marks }) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      const canvas = document.createElement("canvas");
      const labelWidth = 30;
      const labelHeight = 24;
      const columns = Math.max(1, Math.floor(image.width / labelWidth));
      const rows = Math.ceil(marks.length / columns);
      canvas.width = Math.max(image.width, labelWidth);
      canvas.height = Math.max(image.height, rows * labelHeight);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not draw the picture.");
      ctx.drawImage(image, 0, 0);
      for (const {
        box: { x, y, width, height },
      } of marks) {
        ctx.lineWidth = 4;
        ctx.strokeStyle = "#ed1246";
        ctx.strokeRect(x, y, width, height);
      }
      const slots = Array.from(
        { length: columns * Math.floor(canvas.height / labelHeight) },
        (_, i) => ({
          left: (i % columns) * labelWidth,
          top: Math.floor(i / columns) * labelHeight,
        }),
      );
      const labels = marks.map(({ box: { x, y }, number }) => {
        const distance = ({ left, top }: (typeof slots)[number]) =>
          (left - x) ** 2 + (top - y) ** 2;
        slots.sort((a, b) => distance(a) - distance(b));
        const slot = slots.shift();
        if (!slot) throw new Error("Could not label the picture.");
        const { left, top } = slot;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(left + labelWidth / 2, top + labelHeight / 2);
        ctx.stroke();
        return { left, top, number };
      });
      for (const { left, top, number } of labels) {
        ctx.fillStyle = "#9b0031";
        ctx.fillRect(left, top, labelWidth - 2, labelHeight - 2);
        ctx.fillStyle = "white";
        ctx.font = "bold 18px sans-serif";
        ctx.fillText(String(number), left + 5, top + 20);
      }
      return canvas.toDataURL("image/webp", 0.8).split(",")[1] ?? "";
    },
    { src, marks },
  );
}

async function compare(page: Page, before: string, after: string, crops: [Box, Box]) {
  return page.evaluate(
    async ({ before, after, crops }) => {
      const pictures = await Promise.all(
        [before, after].map(async (src) => {
          const image = new Image();
          image.src = src;
          await image.decode();
          return image;
        }),
      );
      const canvas = document.createElement("canvas");
      const scale = Math.min(
        1,
        600 / Math.max(...crops.map(({ width }) => width)),
        800 / Math.max(...crops.map(({ height }) => height)),
      );
      const widths = crops.map(({ width }) => Math.ceil(width * scale));
      const height = Math.ceil(Math.max(...crops.map(({ height }) => height)) * scale);
      const firstWidth = widths[0] ?? 0;
      canvas.width = firstWidth + (widths[1] ?? 0) + 12;
      canvas.height = height + 34;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not draw the comparison.");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      pictures.forEach((picture, index) => {
        const left = index ? firstWidth + 12 : 0;
        ctx.fillStyle = "#111";
        ctx.font = "bold 16px sans-serif";
        ctx.fillText(index ? "After" : "Before", left, 23);
        const box = crops[index];
        if (box)
          ctx.drawImage(
            picture,
            box.x,
            box.y,
            box.width,
            box.height,
            left,
            34,
            widths[index] ?? 0,
            Math.ceil(box.height * scale),
          );
      });
      return canvas.toDataURL("image/webp", 0.85).split(",")[1] ?? "";
    },
    { before, after, crops },
  );
}

function sameRegion(box: Box, picture: Picture): Box {
  const width = Math.min(box.width, picture.width);
  const height = Math.min(box.height, picture.height);
  return {
    x: Math.min(box.x, picture.width - width),
    y: Math.min(box.y, picture.height - height),
    width,
    height,
  };
}

async function artifacts(
  round: string,
  review: Round,
  makeReport: (saved: Set<string>) => string,
  points: ComparisonPoint[] = [],
) {
  const folder = process.env.RUNVO_ARTIFACTS;
  if (!folder) throw new Error("RUNVO_ARTIFACTS is missing.");
  await mkdir(folder, { recursive: true });
  const finished = join(root, "results", round);
  await mkdir(finished, { recursive: true });
  const file = round === "before" ? "design-review.md" : "design-comparison.md";
  const omitted: string[] = [];
  const sameRegions: string[] = [];
  const saved = new Set<string>();
  let bytes = Buffer.byteLength(makeReport(saved)) + 10_000;
  const save = async (name: string, encoded: string) => {
    const data = Buffer.from(encoded, "base64");
    if (!data.length || bytes + data.length > budget) {
      omitted.push(name);
      return;
    }
    bytes += data.length;
    await Bun.write(join(finished, name), data);
    await copyFile(join(finished, name), join(folder, name));
    saved.add(name);
  };
  const before = points.length ? (await shots("before")).pictures : [];
  const after = points.length ? (await shots("after")).pictures : [];
  if (review.findings.length || points.length)
    await draw(async (page) => {
      for (const point of points) {
        const match = review.reviews
          .flatMap((one) => ("scores" in one ? one.outcomes : []))
          .find(
            ({ point: id, location }) =>
              id === point.id &&
              point.findings.some(({ picture }) => picture === location?.picture),
          )?.location;
        const finding =
          point.findings.find(({ picture }) => match?.picture === picture) ??
          point.findings.find(({ picture }) => after.some(({ file }) => file === picture));
        const firstPicture = before.find(({ file }) => file === finding?.picture);
        const secondPicture = after.find(({ file }) => file === finding?.picture);
        if (!finding || !firstPicture || !secondPicture) continue;
        const a = await image(working("before", finding.picture));
        const b = await image(working("after", secondPicture.file));
        const pad = ({ x, y, width, height }: Box, picture: Picture) =>
          clip({ x: x - 16, y: y - 16, width: width + 32, height: height + 32 }, picture);
        const firstCrop = pad(finding.box, firstPicture);
        if (!firstCrop) continue;
        const secondCrop = match && pad(match.box, secondPicture);
        const name = `${point.id}-before-after.webp`;
        await save(
          name,
          await compare(page, a, b, [
            firstCrop,
            secondCrop ?? sameRegion(firstCrop, secondPicture),
          ]),
        );
        if (!secondCrop && saved.has(name)) sameRegions.push(point.id);
      }
      for (const picture of new Set(review.findings.map(({ picture }) => picture))) {
        await save(
          markedName(round, picture),
          await mark(
            page,
            await image(working(round, picture)),
            review.findings.filter((finding) => finding.picture === picture),
          ),
        );
      }
    });
  let report = makeReport(saved);
  if (omitted.length) report += `\nPictures unavailable in this report:\n${omitted.join("\n")}\n`;
  if (sameRegions.length)
    report += `\nUsed the original region in both pictures for ${sameRegions.join(", ")} because no reviewer supplied a new box.\n`;
  await Bun.write(join(finished, file), report);
  await copyFile(join(finished, file), join(folder, file));
}

async function challenge(round: string) {
  const word = Array.from(randomBytes(10), (value) => "ABCDEFGHJKLMNPQRSTUVWXYZ"[value % 24]).join(
    "",
  );
  await draw(async (page) => {
    await page.setViewportSize({ width: 420, height: 130 });
    await page.setContent(
      '<body style="font: bold 38px sans-serif; text-align: center; padding-top: 26px"></body>',
    );
    await page.locator("body").evaluate((body, text) => {
      body.textContent = text;
    }, word);
    const image = await page.screenshot();
    const webp = await mark(page, `data:image/png;base64,${image.toString("base64")}`, []);
    if (!webp) throw new Error("Could not save the visibility check.");
    await Bun.write(working(round, "read-this.webp"), Buffer.from(webp, "base64"));
  });
  await output({ digest: digest(word) });
}

async function summarize(round: string) {
  const data = collect(await shots(round), []);
  await artifacts(round, data, () => describe(data, "before"));
  requireReviews(data);
  await Bun.write(join(root, "round-one.json"), JSON.stringify(data));
  await output({
    overall: data.overall,
    reviewers: reviewerScores(data),
    findings: data.findings.length,
  });
}

async function propose() {
  const round: Round = await Bun.file(join(root, "round-one.json")).json();
  const { points, conflicts } = plan(round);
  const target = Number(process.env.TARGET);
  const ask =
    round.overall !== null &&
    round.overall < target &&
    points.length > 0 &&
    process.env.FIX === "true";
  const definition = pointsText(points, false);
  const proposals = pointsText(points, true);
  const report = [
    scoresText(round),
    "",
    "## Proposed fixes",
    "",
    proposals || "None",
    "",
    "## Conflicts with earlier decisions",
    "",
    ...conflicts.map(
      ({ change, pages, conflict, findings }) =>
        `${change} (${pages}; findings ${findings.map(({ number }) => number).join(", ")}): ${conflict}`,
    ),
  ].join("\n");
  const folder = process.env.RUNVO_ARTIFACTS;
  if (!folder) throw new Error("RUNVO_ARTIFACTS is missing.");
  await mkdir(folder, { recursive: true });
  const path = join(root, "results", "before", "design-plan.md");
  await Bun.write(path, report);
  await copyFile(path, join(folder, "design-plan.md"));
  const comparison: ComparisonPoint[] = points.map(({ id, change, pages, findings }) => ({
    id,
    change,
    pages,
    findings: findings.map(({ number, picture, box }) => ({ number, picture, box })),
  }));
  await Bun.write(join(root, "comparison-points.json"), JSON.stringify(comparison));
  await output({
    ask,
    definition,
    paths: [...new Set(points.flatMap(({ paths }) => paths))],
    summary: `${scoresText(round)}\n\n${proposals}`,
  });
}

async function finish() {
  const first = record(json(process.env.FIRST).reviewers);
  const points: ComparisonPoint[] = await Bun.file(join(root, "comparison-points.json")).json();
  const second = collect(await shots("after"), points);
  const latest = reviewerScores(second);
  const scores = makers.map(
    (maker) => `${maker}: ${first[maker] ?? "no score"} → ${latest[maker] ?? "no score"}`,
  );
  const report = (saved: Set<string>) =>
    [
      "# Design review comparison",
      "",
      "Round 1 → Round 2",
      ...scores,
      "",
      ...points.flatMap(({ id, change, pages }) => [
        `## ${id}. ${change} (${pages})`,
        saved.has(`${id}-before-after.webp`)
          ? `Comparison: ${id}-before-after.webp`
          : "Comparison unavailable.",
        ...second.reviews.flatMap((review) =>
          "scores" in review
            ? review.outcomes
                .filter(({ point }) => point === id)
                .map(
                  ({ verdict, note }) =>
                    `${review.maker}: ${Object.entries(verdicts).find(([key]) => key === verdict)?.[1]} — ${note}`,
                )
            : [],
        ),
        "",
      ]),
      "The first round’s detailed findings are in design-review.md.",
      "",
      describe(second, "after"),
    ].join("\n");
  await artifacts("after", second, report, points);
  requireReviews(second);
  await output({ summary: scores.join("\n") });
}

if (import.meta.main) {
  process.env.TMPDIR = "/dev/shm";
  switch (Bun.argv[2]) {
    case "challenge":
      if (Bun.argv[3] !== "before" && Bun.argv[3] !== "after")
        throw new Error("Expected before or after.");
      await challenge(Bun.argv[3]);
      break;
    case "summarize":
      await summarize("before");
      break;
    case "propose":
      await propose();
      break;
    case "finish":
      await finish();
      break;
    default:
      throw new Error("Expected challenge, summarize, propose or finish.");
  }
}
