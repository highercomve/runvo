import { setImmediate } from "node:timers/promises";
import type { Operations } from "@runvo/api";
import {
  type Caller,
  containsKnowledgeSecret,
  id,
  ok,
  type RunId,
  refuse,
  safeHref,
} from "@runvo/core";
import type { Ports, ReadTx } from "@runvo/ports";
import { explainerMask, maskFor } from "../connections";
import { projectOf } from "../projects";
import { allowed, denied, type Item, versionOf, visibleMemory } from "./index";

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const tooLarge = () => refuse("invalid", "This download exceeds 64 MiB or 10,000 entries.");
const encoder = new TextEncoder();

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let crc = i;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

function checksum(bytes: Uint8Array) {
  let crc = -1;
  for (const byte of bytes) crc = (crc >>> 8) ^ (crcTable[(crc ^ byte) & 255] ?? 0);
  return (crc ^ -1) >>> 0;
}

function archive() {
  const files: Uint8Array<ArrayBuffer>[] = [];
  const directory: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  let directorySize = 0;
  return {
    add(path: string, text: string) {
      const name = encoder.encode(path);
      const data = encoder.encode(text);
      const localSize = 30 + name.length;
      const centralSize = 46 + name.length;
      if (offset + localSize + data.length + directorySize + centralSize + 22 > MAX_BYTES)
        return false;
      const crc = checksum(data);
      const local = new Uint8Array(localSize);
      const central = new Uint8Array(centralSize);
      const l = new DataView(local.buffer);
      const c = new DataView(central.buffer);
      l.setUint32(0, 0x04034b50, true);
      c.setUint32(0, 0x02014b50, true);
      // "Made on Unix", with ordinary file rights: otherwise some programs read the names in an old
      // DOS alphabet.
      c.setUint16(4, 0x0314, true);
      c.setUint32(38, 0o100644 * 0x10000, true);
      // Stored data, with the same DOS date on every export.
      for (const [header, start] of [
        [l, 4],
        [c, 6],
      ] as const) {
        header.setUint16(start, 20, true);
        header.setUint16(start + 2, 0x0800, true);
        header.setUint16(start + 8, 0x21, true);
        header.setUint32(start + 10, crc, true);
        header.setUint32(start + 14, data.length, true);
        header.setUint32(start + 18, data.length, true);
        header.setUint16(start + 22, name.length, true);
      }
      c.setUint32(42, offset, true);
      local.set(name, 30);
      central.set(name, 46);
      files.push(local, data);
      directory.push(central);
      offset += localSize + data.length;
      directorySize += centralSize;
      return true;
    },
    finish() {
      const end = new Uint8Array(22);
      const e = new DataView(end.buffer);
      e.setUint32(0, 0x06054b50, true);
      e.setUint16(8, directory.length, true);
      e.setUint16(10, directory.length, true);
      e.setUint32(12, directorySize, true);
      e.setUint32(16, offset, true);
      return [...files, ...directory, end];
    },
  };
}

function slug(value: string, fallback: string) {
  const name = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-");
  // Count whole characters and leave room for the prefix, suffix and extension within 255 UTF-8
  // bytes.
  return Array.from(name).slice(0, 55).join("").replace(/^-|-$/g, "") || fallback;
}

const inline = (value: string) =>
  value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/[!-/:-@[-`{-~]/g, "\\$&");
const date = (at: number) => new Date(at).toISOString();
const stateLabels = {
  in_use: "In use",
  retired: "Retired",
  rejected: "Rejected",
  suggested: "Suggested",
  still_true: "Still true?",
};

function exportEntry(tx: ReadTx, item: Item) {
  const version = versionOf(tx, item.id, item.version);
  const decision =
    item.state === "rejected" ? "reject" : item.state === "retired" ? "retire" : undefined;
  const last =
    decision &&
    tx
      .table("knowledge_decisions")
      .find({ item_id: item.id, decision })
      .sort((a, b) => b.at - a.at)[0];
  const sources = tx.table("knowledge_sources").find({ item_id: item.id, version: item.version });
  const origins =
    tx.knowledgeVersionRuns?.(item.id) ??
    tx
      .table("knowledge_versions")
      .find({ item_id: item.id })
      .flatMap(({ run_id }) => (run_id ? [run_id] : []));
  const runs = new Set(origins);
  for (const { kind, ref } of sources) {
    if (kind !== "run") continue;
    const parsed = id<"run">().safeParse(ref);
    if (parsed.success) runs.add(parsed.data);
  }
  return { item, version, sources, last: last || undefined, runs: [...runs].sort() };
}

function markdown(entry: ReturnType<typeof exportEntry>, mask: (value: string) => string) {
  const { item, version, sources, last } = entry;
  const header = [
    `# ${inline(mask(version.title))}`,
    "",
    `- Kind: ${item.kind}`,
    `- When it applies: ${inline(mask(version.applies_when))}`,
    `- State: ${stateLabels[item.state]}`,
    `- Created: ${date(item.created_at)}`,
    `- Version ${item.version}: ${date(version.created_at)}`,
  ];
  if (item.confirmed_at !== undefined) header.push(`- Last confirmed: ${date(item.confirmed_at)}`);
  if (item.state === "retired" || item.state === "rejected") {
    if (last) header.push(`- Decided: ${date(last.at)}`);
    header.push(`- Reason: ${last?.reason ? inline(mask(last.reason)) : "None recorded"}`);
  }
  for (const { ref, kind, seen_at } of sources) {
    const masked = mask(ref);
    const url =
      masked === ref && safeHref(ref) === ref && !/[\p{Cc}\p{Cf}]/u.test(ref)
        ? URL.parse(ref)
        : null;
    const link = url && !url.username && !url.password;
    header.push(`- Source (${kind}): ${link ? `<${ref}>` : inline(masked)} · ${date(seen_at)}`);
  }
  const body = mask(version.body).replace(/\r\n?/g, "\n");
  const fence = "~".repeat(
    (body.match(/~+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length + 1), 3),
  );
  return [...header, "", fence, body, fence, ""].join("\n");
}

export function makeKnowledgeExport({ store, vault, clock }: Ports) {
  let building = false;
  return async (
    who: Caller,
    { project, includeArchived }: Operations["knowledge.export"]["in"],
  ) => {
    if (!store.read((tx) => allowed(tx, who, "knowledge.export"))) return denied();
    if (building)
      return refuse("unavailable", "A knowledge download is being prepared. Try again shortly.");
    building = true;
    try {
      const saved = store.read((tx) => {
        if (project && !projectOf(tx, project)) return;
        const items = tx.table("knowledge_items");
        const states =
          includeArchived && who.entry !== "main_agent"
            ? (["in_use", "retired", "rejected"] as const)
            : (["in_use"] as const);
        const proposals = tx.table("knowledge_proposals");
        const selected = states.flatMap(
          (state) =>
            tx.searchKnowledge?.({
              words: "",
              owner: { project, state },
              limit: MAX_ENTRIES + 1,
            }) ??
            items
              .find({ project_id: project, state })
              .filter(({ id }) => !proposals.get(id))
              .slice(0, MAX_ENTRIES + 1),
        );
        return {
          items: selected
            .filter((item) => visibleMemory(who, item))
            .sort((a, b) => (a.id < b.id ? -1 : 1)),
          hide: explainerMask(tx, vault),
        };
      });
      if (!saved) return refuse("not_found", "There is no such project.");
      if (saved.items.length > MAX_ENTRIES) return tooLarge();
      const zip = archive();
      const folders = new Map<string, string>();
      const index = [project ? "# Project knowledge" : "# Global knowledge", ""];
      for (let start = 0; start < saved.items.length; start += 32) {
        await setImmediate();
        const batch = saved.items.slice(start, start + 32);
        const runMasks = new Map<RunId, ReturnType<typeof maskFor>>();
        const entries = store.read((tx) =>
          batch.flatMap((item) => {
            const current = tx.table("knowledge_items").get(item.id);
            if (
              !current ||
              !visibleMemory(who, current) ||
              current.version !== item.version ||
              current.state !== item.state ||
              current.project_id !== project ||
              current.confirmed_at !== item.confirmed_at
            )
              return [];
            const entry = exportEntry(tx, current);
            if (who.entry === "main_agent")
              entry.sources = entry.sources.map((source) => ({ ...source, quote: undefined }));
            for (const run of entry.runs) {
              if (!runMasks.has(run)) runMasks.set(run, maskFor(tx, vault, run));
            }
            return [entry];
          }),
        );
        if (entries.length !== batch.length)
          return refuse(
            "changed_meanwhile",
            "Knowledge changed while the download was being prepared. Download it again.",
          );
        for (const entry of entries) {
          const mask = (value: string) => {
            for (const run of entry.runs) value = runMasks.get(run)?.text(value) ?? value;
            const hidden = saved.hide(value).replace(/(\bhttps?:\/\/)[^\s/@]+@/gi, "$1***@");
            return containsKnowledgeSecret(hidden, () => false) ? "***" : hidden;
          };
          const topic = mask(entry.item.topic ?? "");
          let folder = folders.get(topic);
          if (!folder) {
            folder = `topic-${slug(topic, "general")}-${folders.size + 1}`;
            folders.set(topic, folder);
          }
          const title = mask(entry.version.title);
          const path = `${folder}/${slug(title, "entry")}-${index.length - 1}.md`;
          if (!zip.add(path, markdown(entry, mask))) return tooLarge();
          index.push(`- [${inline(title)}](${path})`);
        }
      }
      if (!zip.add("index.md", `${index.join("\n")}\n`)) return tooLarge();
      store.change((tx) =>
        tx.table("audit").add({
          id: clock.newId(),
          at: clock.now(),
          by: who.actor,
          entry: who.entry,
          ...(who.key && { key: who.key.name }),
          action: "knowledge.export",
          about: project ?? "",
          allowed: true,
        }),
      );
      return ok(zip.finish());
    } finally {
      building = false;
    }
  };
}
