import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { Files } from "@runvo/ports";
import { pathFor, prepareFolder, removeFile, replaceFile } from "./disk";

export function openFiles(folder: string): Files {
  const ready = prepareFolder(folder);
  void ready.catch(() => {});
  return {
    async save(id, data) {
      const file = pathFor(folder, id);
      await ready;
      return replaceFile(file, async (temporary) => {
        const hash = new Bun.CryptoHasher("sha256");
        let size = 0;
        await pipeline(
          data,
          async function* (chunks: AsyncIterable<Uint8Array>) {
            await ready;
            for await (const chunk of chunks) {
              hash.update(chunk);
              size += chunk.byteLength;
              yield chunk;
            }
          },
          createWriteStream(temporary),
        );
        return { hash: hash.digest("hex"), size };
      });
    },
    async *read(id) {
      await ready;
      for await (const chunk of createReadStream(pathFor(folder, id))) yield chunk;
    },
    async remove(id) {
      await ready;
      await removeFile(pathFor(folder, id));
    },
  };
}
