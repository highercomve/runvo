import StreamJson from "stream-json";

type Fields = { [key: string]: Selection };
type Selection = true | Fields | [Fields, (item: unknown) => string | undefined];

type Frame = {
  select?: Selection;
  value?: Record<string, unknown> | Map<string, unknown>;
  key?: string;
};

const SHORT = 1024;

/** Read one JSON object per complete line, keeping just the selected metadata. */
export async function* transcript(
  pieces: AsyncIterable<Uint8Array>,
  selection: Fields,
): AsyncGenerator<unknown> {
  const parser = StreamJson.parser({ jsonStreaming: true, packValues: false });
  const stack: Frame[] = [];
  let scalar = "";
  let entry: unknown;
  let complete = 0;
  let pending = false;
  let error: Error | undefined;
  const fail = () => new Error("Invalid conversation record.");
  const selected = (): Selection | undefined => {
    const frame = stack.at(-1);
    if (!frame) return selection;
    if (frame.value instanceof Map)
      return Array.isArray(frame.select) ? frame.select[0] : undefined;
    const fields = frame.select;
    return frame.key !== undefined &&
      fields &&
      fields !== true &&
      !Array.isArray(fields) &&
      Object.hasOwn(fields, frame.key)
      ? fields[frame.key]
      : undefined;
  };

  const put = (value: unknown) => {
    const frame = stack.at(-1);
    if (!frame) {
      entry = value;
      complete++;
    } else if (frame.value instanceof Map) {
      const key = Array.isArray(frame.select) ? frame.select[1](value) : undefined;
      if (key !== undefined) frame.value.set(key, value);
    } else if (frame.value && frame.key !== undefined) frame.value[frame.key] = value;
  };

  parser.on("error", (caught: Error) => {
    error = caught;
  });
  parser.on("data", (token: { name: string; value?: unknown }) => {
    if (error) return;
    switch (token.name) {
      case "startObject":
      case "startArray": {
        if (stack.length >= 512) {
          error = fail();
          return;
        }
        const select = selected();
        const value: Frame["value"] =
          select && (token.name === "startArray" ? new Map() : Object.create(null));
        stack.push({ select, value });
        break;
      }
      case "endObject":
      case "endArray": {
        const frame = stack.pop();
        if (frame?.value !== undefined)
          put(frame.value instanceof Map ? [...frame.value.values()] : frame.value);
        break;
      }
      case "startKey":
      case "startString":
      case "startNumber":
        scalar = "";
        break;
      case "stringChunk":
      case "numberChunk":
        if (typeof token.value === "string" && scalar.length < SHORT)
          scalar += token.value.slice(0, SHORT - scalar.length);
        break;
      case "endKey": {
        const frame = stack.at(-1);
        if (frame) frame.key = scalar;
        break;
      }
      case "endString":
      case "endNumber":
        if (selected()) put(token.name === "endNumber" ? Number(scalar) : scalar);
        break;
      case "trueValue":
      case "falseValue":
      case "nullValue":
        if (selected()) put(token.value);
    }
  });

  const write = (piece: Uint8Array) =>
    new Promise<void>((resolve, reject) =>
      parser.write(piece, (error) => (error ? reject(error) : resolve())),
    );
  try {
    for await (const bytes of pieces) {
      // Bound the work before the deadline timer can run, even if the source supplies a large
      // chunk.
      for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
        const piece = bytes.subarray(offset, offset + 64 * 1024);
        let from = 0;
        for (let end = piece.indexOf(10); end >= 0; end = piece.indexOf(10, from)) {
          await write(piece.subarray(from, end + 1));
          if (complete !== 1 || stack.length || error) throw fail();
          yield entry;
          entry = undefined;
          complete = 0;
          pending = false;
          from = end + 1;
        }
        if (from < piece.length) {
          await write(piece.subarray(from));
          if (error) throw error;
          pending = true;
        }
      }
    }
    if (pending || error) throw fail();
  } finally {
    parser.destroy();
  }
}
