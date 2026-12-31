// null means the client has more to send. An empty string means the greeting is refused.
export const greetingLimit = 32 * 1024;

export function greeting(listed: boolean) {
  const chunks: Buffer[] = [];
  let offset = 0;
  let size = 0;
  let length = 0;
  return (input: Buffer): string | null => {
    while (offset + 5 <= input.length) {
      if (chunks.length === 16) return "";
      if (input[offset] !== 22 || input[offset + 1] !== 3) return "";
      const end = offset + 5 + input.readUInt16BE(offset + 3);
      const record = input.subarray(offset + 5, end);
      if (end === offset + 5 || end - offset - 5 > 16384) return "";
      if (end > greetingLimit) return "";
      if (end > input.length) return null;
      chunks.push(record);
      size += record.length;
      offset = end;
      if (!length && size >= 4) {
        const header = Buffer.concat(chunks, 4);
        if (header[0] !== 1) return "";
        length = 4 + header.readUIntBE(1, 3);
        if (length > greetingLimit) return "";
      }
      if (length && size >= length) return serverName(Buffer.concat(chunks, length), listed);
    }
    return offset >= greetingLimit || chunks.length === 16 ? "" : null;
  };
}

function serverName(hello: Buffer, listed: boolean): string {
  let pos = 4 + 2 + 32;
  function take(length: number): Buffer {
    const end = pos + length;
    if (end > hello.length) throw new RangeError("Incomplete TLS greeting");
    const bytes = hello.subarray(pos, end);
    pos = end;
    return bytes;
  }
  try {
    take(take(1).readUInt8());
    take(take(2).readUInt16BE());
    take(take(1).readUInt8());
    const extensionsSize = take(2).readUInt16BE();
    if (pos + extensionsSize !== hello.length) return "";
    let name = "";
    let seenName = false;
    while (pos < hello.length) {
      const type = take(2).readUInt16BE();
      const extension = take(take(2).readUInt16BE());
      if (type === 0xfe0d && listed) return "";
      if (type !== 0) continue;
      if (seenName || extension.length < 5 || extension[2] !== 0) return "";
      seenName = true;
      if (
        extension.readUInt16BE() !== extension.length - 2 ||
        extension.readUInt16BE(3) !== extension.length - 5
      )
        return "";
      name = extension.subarray(5).toString("latin1").toLowerCase();
    }
    return name;
  } catch {
    return "";
  }
}
