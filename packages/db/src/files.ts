import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { Files } from "@runvo/ports";
import { makeFolder, pathFor, removeFile, replaceFile } from "./disk";

export function openFiles(folder: string): Files {
  return {
    async save(id, data) {
      const file = pathFor(folder, id);
      await makeFolder(folder);
      return replaceFile(file, async (temporary) => {
        const hash = new Bun.CryptoHasher("sha256");
        let size = 0;
        await pipeline(
          data,
          async function* (chunks: AsyncIterable<Uint8Array>) {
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
      for await (const chunk of createReadStream(pathFor(folder, id))) yield chunk;
    },
    remove: (id) => removeFile(pathFor(folder, id)),
  };
}
