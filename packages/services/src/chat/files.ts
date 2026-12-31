import type { ChatFile } from "@runvo/api";
import {
  ATTACHMENTS,
  CHAT_FILES,
  type ConversationId,
  chatFileProblem,
  type FileId,
  ok,
  type Problem,
  pictureOf,
  type Result,
  reached,
  refuse,
  safeFileName,
  UNSENT_FILE_LIFE,
  visibleName,
} from "@runvo/core";
import type { Clock, Ports, ReadTx, Row, Tx } from "@runvo/ports";
import { explainerMask } from "../connections";
import { beginRetentionHold, isBackupHoldActive } from "../system/backup";

type FileRow = Row<"chat_files">;
type Hide = (text: string) => string;
const PIECE = 2_000_000;

export const fileView = ({ id, name, size, picture, missing }: FileRow, hide: Hide): ChatFile => ({
  id,
  name: hide(name),
  size,
  ...(picture && { picture }),
  ...(missing && { missing }),
});

export const filesOf = (tx: ReadTx, message: Row<"chat_messages">): FileRow[] =>
  (message.files ?? []).flatMap((id) => tx.table("chat_files").get(id) ?? []);

export const unsentFiles = (tx: ReadTx, conversation: ConversationId): FileRow[] =>
  tx
    .table("chat_files")
    .find({ conversation })
    .filter(({ hash, message, gone }) => hash && !message && !gone)
    .reverse();

export function dropContext(tx: Tx, clock: Clock, message: Row<"chat_messages">) {
  if (!message.contextFiles?.length) return;
  for (const archive of message.contextFiles) {
    tx.table("chat_files").add({
      id: clock.newId() as FileId,
      conversation: message.conversation,
      at: clock.now(),
      name: "",
      size: 0,
      message: archive,
      gone: true,
    });
  }
  wantTidy(tx);
}

export const placeOf = ({ message, as }: FileRow) => `${ATTACHMENTS}/${message}/${as}`;

/** Deletes what is marked, soon. */
export function wantTidy(tx: Tx) {
  if (tx.table("chat_files").find({ gone: true }, { limit: 1 }).length)
    tx.jobs.add({ key: "chat_files", job: { do: "chat_files" } });
}

export function dropFiles(tx: Tx, rows: FileRow[]) {
  for (const row of rows) tx.table("chat_files").replace(row, { ...row, gone: true });
  wantTidy(tx);
}

const wantUnsentTidy = (tx: Tx, id: FileId, at: number) =>
  tx.jobs.add({
    key: `chat_files:${id}`,
    notBefore: at + UNSENT_FILE_LIFE,
    job: { do: "chat_files" },
  });

/** Takes them back from a message that wasn't sent, so that another one can have them. */
export function freeFiles(tx: Tx, clock: Clock, message: Row<"chat_messages">) {
  const rows = filesOf(tx, message);
  for (const row of rows) {
    tx.table("chat_files").replace(row, {
      ...row,
      message: undefined,
      as: undefined,
      at: clock.now(),
    });
    wantUnsentTidy(tx, row.id, clock.now());
  }
  // The agent may have its copy already: this row remembers that it has to go.
  if (rows.length)
    tx.table("chat_files").add({
      id: clock.newId() as FileId,
      conversation: message.conversation,
      at: clock.now(),
      name: "",
      size: 0,
      message: message.id,
      gone: true,
    });
  wantTidy(tx);
}

/** Gives them to a message, in the same transaction that saves it. */
export function takeFiles(
  tx: Tx,
  conversation: ConversationId,
  message: string,
  ids: FileId[],
): Result<FileRow[]> {
  const rows: FileRow[] = [];
  for (const id of new Set(ids)) {
    const row = tx.table("chat_files").get(id);
    if (row?.conversation !== conversation || !row.hash || row.message || row.gone || row.missing)
      return refuse(
        "changed_meanwhile",
        `${row ? `"${visibleName(row.name)}"` : "An attachment"} isn't there any more. Remove it and add it again.`,
      );
    const problem = chatFileProblem({ ...row, picture: !!row.picture }, rows);
    if (problem) return refuse("invalid", problem);
    rows.push({
      ...row,
      message,
      as: safeFileName(
        row.name,
        rows.flatMap(({ as }) => as ?? []),
      ),
    });
  }
  for (const row of rows) {
    const before = tx.table("chat_files").get(row.id);
    if (before) tx.table("chat_files").replace(before, row);
  }
  return ok(rows);
}

export function ageFiles(tx: Tx, clock: Clock) {
  const unsent = tx
    .table("chat_files")
    .find()
    .filter(({ message, gone }) => !message && !gone);
  const old = ({ at }: FileRow) => at <= clock.now() - UNSENT_FILE_LIFE;
  dropFiles(tx, unsent.filter(old));
  // The job of a file may have been made before its time began anew.
  for (const row of unsent) if (!old(row)) wantUnsentTidy(tx, row.id, row.at);
}

class Refused extends Error {
  constructor(readonly problem: Problem) {
    super(problem.text);
  }
}

export function chatFiles({ store, clock, files, backend, vault }: Ports) {
  const coming = new Map<FileId, { stop(): void; over: Promise<unknown> }>();
  const handing = new Map<ConversationId, Promise<unknown>>();
  const get = (id: FileId) => store.read((tx) => tx.table("chat_files").get(id));
  const gone = () => refuse("not_found", "This attachment isn't there any more. Add it again.");
  const view = (row: FileRow) =>
    fileView(
      row,
      store.read((tx) => explainerMask(tx, vault)),
    );

  async function save(
    row: FileRow,
    bytes: AsyncIterable<Uint8Array>,
    stopped: Promise<never>,
  ): Promise<Result<ChatFile>> {
    let begin = new Uint8Array(0);
    let picture: FileRow["picture"];
    async function* checked() {
      let size = 0;
      const look = () => {
        picture = pictureOf(begin);
        const text = chatFileProblem({ ...row, picture: !!picture }, []);
        if (text) throw new Refused({ code: "invalid", text });
      };
      const incoming = bytes[Symbol.asyncIterator]();
      for (;;) {
        const { done, value: chunk } = await Promise.race([incoming.next(), stopped]);
        if (done) break;
        if (size < 12) {
          begin = Buffer.concat([begin, chunk.subarray(0, 12 - size)]);
          if (begin.length === 12) look();
        }
        size += chunk.length;
        if (size > row.size) break;
        yield chunk;
      }
      if (begin.length < 12) look();
      if (size !== row.size)
        throw new Refused({
          code: "unavailable",
          text: `"${visibleName(row.name)}" didn't arrive completely. Try again.`,
        });
    }
    let hash: string;
    try {
      ({ hash } = await files.save(row.id, checked()));
    } catch (error) {
      if (error instanceof Refused) return { ok: false, problems: [error.problem] };
      throw error;
    }
    reached("server.chat_file_saved");
    const saved = store.change((tx) => {
      const before = tx.table("chat_files").get(row.id);
      if (!before || before.gone) return;
      const next = { ...before, hash, picture, at: clock.now() };
      const conversations = tx.table("conversations");
      const draft = conversations.get(before.conversation);
      if (draft?.draft && !draft.deleted) conversations.replace(draft, { ...draft, at: next.at });
      tx.table("chat_files").replace(before, next);
      wantUnsentTidy(tx, row.id, next.at);
      return next;
    });
    if (saved) return ok(view(saved));
    await files.remove(row.id);
    return gone();
  }

  return {
    /**
     * The bytes of a file that `chat.upload` announced. Sending them again is safe; the newest
     * attempt counts.
     */
    async receive(id: FileId, bytes: AsyncIterable<Uint8Array>): Promise<Result<ChatFile>> {
      for (let before = coming.get(id); before; before = coming.get(id)) {
        before.stop();
        await before.over.catch(() => {});
      }
      const row = get(id);
      if (!row || row.gone) return gone();
      if (row.hash) return ok(view(row));
      let stop = () => {};
      const stopped = new Promise<never>((_, reject) => {
        stop = () =>
          reject(
            new Refused({
              code: "changed_meanwhile",
              text: "This file was removed or is being sent again.",
            }),
          );
      });
      stopped.catch(() => {});
      const over = save(row, bytes, stopped);
      const mine = { stop: () => stop(), over };
      coming.set(id, mine);
      try {
        return await over;
      } finally {
        if (coming.get(id) === mine) coming.delete(id);
      }
    },
    open(id: FileId): Result<{ file: ChatFile; bytes: AsyncIterable<Uint8Array> }> {
      const row = get(id);
      if (!row?.hash || row.gone || row.missing)
        return refuse("not_found", "There is no such attachment.");
      return ok({ file: view(row), bytes: files.read(id) });
    },
    async announce(
      conversation: ConversationId,
      name: string,
      size: number,
    ): Promise<Result<ChatFile>> {
      const { disk } = await backend.usage().catch(() => ({ disk: undefined }));
      if (disk)
        return refuse(
          "unavailable",
          "The disk is nearly full. Free some space before you attach files.",
        );
      return store.change((tx) => {
        const owner = tx.table("conversations").get(conversation);
        if (!owner || owner.deleted) return refuse("not_found", "There is no such conversation.");
        const hide = explainerMask(tx, vault);
        const row: FileRow = {
          id: clock.newId() as FileId,
          conversation,
          at: clock.now(),
          name: hide(name) || "file",
          size,
        };
        tx.table("chat_files").add(row);
        if (owner.draft) tx.table("conversations").replace(owner, { ...owner, at: row.at });
        wantUnsentTidy(tx, row.id, row.at);
        return ok(fileView(row, hide));
      });
    },
    drop(id: FileId): Result<null> {
      coming.get(id)?.stop();
      return store.change((tx) => {
        const row = tx.table("chat_files").get(id);
        if (row?.message) return refuse("changed_meanwhile", "This attachment was already sent.");
        if (row && !row.gone) dropFiles(tx, [row]);
        return ok(null);
      });
    },
    /**
     * Deletes the marked files: first the agent's copies, then ours, and at last the row that
     * remembers them. False: later.
     */
    async tidy(): Promise<boolean> {
      if (isBackupHoldActive()) return false;
      const release = beginRetentionHold();
      try {
        store.change((tx) => ageFiles(tx, clock));
        const rows = store.read((tx) => tx.table("chat_files").find({ gone: true }));
        for (const conversation of new Set(
          rows.flatMap((row) => (row.message ? [row.conversation] : [])),
        )) {
          await handing.get(conversation)?.catch(() => {});
          const messages = rows.flatMap((row) =>
            row.conversation === conversation && row.message ? [row.message] : [],
          );
          await backend.tidy_attachments(conversation, [...new Set(messages)]);
        }
        for (const { id } of rows) {
          coming.get(id)?.stop();
          await coming.get(id)?.over.catch(() => {});
          await files.remove(id);
          reached("server.chat_file_removed");
          store.change((tx) => tx.table("chat_files").remove(id));
        }
        return true;
      } finally {
        release();
      }
    },
    handContext(
      conversation: ConversationId,
      message: string,
      archive: string,
      text: string,
      wanted: () => boolean,
    ) {
      return tracked(conversation, handContext(conversation, message, archive, text, wanted));
    },
    /**
     * Puts the attachments of a message into the agent's folder. Undefined: it isn't wanted any
     * more.
     */
    handOver(
      conversation: ConversationId,
      message: string,
      rows: FileRow[],
      wanted: () => boolean,
    ): Promise<Result<null> | undefined> {
      return tracked(conversation, handOver(conversation, message, rows, wanted));
    },
  };

  function tracked<T>(conversation: ConversationId, over: Promise<T>) {
    handing.set(conversation, over);
    const settled = () => void (handing.get(conversation) === over && handing.delete(conversation));
    over.then(settled, settled);
    return over;
  }

  async function handContext(
    conversation: ConversationId,
    message: string,
    archive: string,
    text: string,
    wanted: () => boolean,
  ): Promise<Result<null> | undefined> {
    const bytes = Buffer.from(text);
    const pieces = Array.from({ length: Math.ceil(bytes.length / 10_000_000) }, (_, index) =>
      bytes.subarray(index * 10_000_000, (index + 1) * 10_000_000),
    );
    if (pieces.length > CHAT_FILES.count)
      return refuse("unavailable", "This conversation's record is too large to hand over.");
    const fileList = pieces.map((part, index) => ({
      name: `record-${index + 1}.jsonl-part`,
      size: part.length,
      hash: Bun.CryptoHasher.hash("sha256", part, "hex"),
    }));
    const known = store.change((tx) => {
      const row = tx.table("chat_messages").get(message);
      if (!row || row.removed || row.state !== "running") return false;
      if (!row.contextFiles?.includes(archive))
        tx.table("chat_messages").replace(row, {
          ...row,
          contextFiles: [...(row.contextFiles ?? []), archive],
        });
      return true;
    });
    if (!known) return;
    const what = { conversation, message: archive, files: fileList };
    let answer = await backend.attach(what);
    while (answer.ok && answer.value.wants) {
      if (!wanted()) return;
      const { file, from } = answer.value.wants;
      const part = pieces[file]?.subarray(from, from + PIECE);
      if (!part?.length)
        return refuse("unavailable", "The runner couldn't take the conversation record.");
      answer = await backend.attach(what, { file, from, data: part.toString("base64") });
      if (answer.ok && answer.value.wants?.file === file && answer.value.wants.from === from)
        return refuse("unavailable", "The runner couldn't take the conversation record.");
    }
    return answer.ok ? ok(null) : answer;
  }

  async function handOver(
    conversation: ConversationId,
    message: string,
    rows: FileRow[],
    wanted: () => boolean,
  ): Promise<Result<null> | undefined> {
    const lost = rows.find(({ missing, hash }) => missing || !hash);
    if (lost)
      return refuse(
        "unavailable",
        `"${visibleName(lost.name)}" is missing, because the backup didn't have it.`,
      );
    const what = {
      conversation,
      message,
      files: rows.map(({ as = "file", size, hash = "" }) => ({ name: as, size, hash })),
    };
    let answer = await backend.attach(what);
    let last = "";
    while (answer.ok && answer.value.wants) {
      const { file, from } = answer.value.wants;
      if (last === `${file}:${from}`) throw new Error("The runner takes no more of an attachment.");
      last = `${file}:${from}`;
      const row = rows[file];
      if (!row) return refuse("unavailable", "The runner asked for an unknown attachment.");
      let at = 0;
      let sent = false;
      const pieces = piecesOf(files.read(row.id));
      for (;;) {
        const piece = await pieces.next().catch(() => undefined);
        if (!piece || (piece.done && !sent))
          return refuse(
            "unavailable",
            `"${visibleName(row.name)}" can't be read from Runvo's files.`,
          );
        if (piece.done) break;
        const begin = Math.max(at, from);
        const part = piece.value.subarray(begin - at);
        at += piece.value.length;
        if (!part.length && row.size) continue;
        if (!wanted()) return undefined;
        answer = await backend.attach(what, {
          file,
          from: begin,
          data: Buffer.from(part).toString("base64"),
        });
        if (!answer.ok) return answer;
        sent = true;
      }
    }
    return answer.ok ? ok(null) : answer;
  }
}

/** At least one piece, also of an empty file. */
async function* piecesOf(bytes: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let parts: Uint8Array[] = [];
  let size = 0;
  let none = true;
  for await (const chunk of bytes) {
    for (let at = 0; at < chunk.length; ) {
      const part = chunk.subarray(at, at + PIECE - size);
      parts.push(part);
      size += part.length;
      at += part.length;
      if (size < PIECE) continue;
      yield Buffer.concat(parts);
      none = false;
      parts = [];
      size = 0;
    }
  }
  if (size || none) yield Buffer.concat(parts);
}
