import { expect, test } from "bun:test";
import { CHAT_FILES, chatFileProblem, pictureOf, safeFileName, visibleName } from "./chatFiles";
import { utf8Length } from "./pipeline/duration";

const bytes = (text: string) => Uint8Array.from(text, (sign) => sign.charCodeAt(0));

test("only the first bytes decide what a picture is", () => {
  expect(pictureOf(bytes("\x89PNG\r\n\x1a\n..."))).toBe("image/png");
  expect(pictureOf(bytes("\xff\xd8\xff\xe0"))).toBe("image/jpeg");
  expect(pictureOf(bytes("GIF89a"))).toBe("image/gif");
  expect(pictureOf(bytes("RIFF\x00\x00\x00\x00WEBPVP8"))).toBe("image/webp");
  for (const other of [
    "",
    "<svg xmlns=",
    "<html>",
    "RIFF\x00\x00\x00\x00WAVE",
    "GIF8",
    "%PDF-1.7",
    " \x89PNG\r\n\x1a\n",
  ])
    expect(pictureOf(bytes(other))).toBeUndefined();
});

test("a tab, a line break and a colour in a name are visible, also where it is named in a sentence", () => {
  expect(visibleName("a\tb\nc\x1b[31m.txt")).toBe("a[U+0009]b[U+000A]c[U+001B][31m.txt");
  expect(
    chatFileProblem({ name: "a\n.zip", size: CHAT_FILES.file + 1, picture: false }, []),
  ).toStartWith('"a[U+000A].zip" is too large.');
});

test("what is too large or too much is named with its limit", () => {
  const file = (size: number, picture = false) => ({ name: "a", size, picture });
  expect(chatFileProblem(file(CHAT_FILES.picture, true), [])).toBeUndefined();
  expect(chatFileProblem(file(CHAT_FILES.picture + 1, true), [])).toBe(
    '"a" is too large. A picture can have at most 10 MB.',
  );
  expect(chatFileProblem(file(CHAT_FILES.file), [file(CHAT_FILES.file)])).toBeUndefined();
  expect(chatFileProblem(file(CHAT_FILES.file + 1), [])).toBe(
    '"a" is too large. A file can have at most 50 MB.',
  );
  expect(chatFileProblem(file(1), [file(CHAT_FILES.file), file(CHAT_FILES.file)])).toContain(
    "at most 100 MB together",
  );
  expect(
    chatFileProblem(
      file(1),
      Array.from({ length: 19 }, () => file(1)),
    ),
  ).toBeUndefined();
  expect(
    chatFileProblem(
      file(1),
      Array.from({ length: 20 }, () => file(1)),
    ),
  ).toContain("at most 20 attachments");
});

const hostile: [string, string][] = [
  ["notes.md", "notes.md"],
  ["Übersicht 日本.txt", "Übersicht 日本.txt"],
  ["../../etc/passwd", ".._.._etc_passwd"],
  ["C:\\Windows\\a.txt", "C:_Windows_a.txt"],
  ["..", "file"],
  [".", "file"],
  ["", "file"],
  ["  ", "file"],
  [".env", ".env"],
  ["a\0b", "a[U+0000]b"],
  ["a\nb", "a[U+000A]b"],
  ["invoice\u202Efdp.exe", "invoice[U+202E]fdp.exe"],
  ["zero\u200Bwidth", "zero[U+200B]width"],
  ["no\u00A0break", "no[U+00A0]break"],
  ["tag\u{E0041}", "tag[U+E0041]"],
  ["half\uD800", "half\uFFFD"],
  ["-rf", "-rf"],
];
test.each(hostile)("the name %j becomes %j, and stays so", (name, safe) => {
  expect(safeFileName(name)).toBe(safe);
  expect(safeFileName(safe)).toBe(safe);
});

test("equal names both stay, also where only the case differs or they are too long", () => {
  expect(safeFileName("a.txt", ["a.txt"])).toBe("a (2).txt");
  expect(safeFileName("A.txt", ["a.txt", "a (2).txt"])).toBe("A (3).txt");
  expect(safeFileName("a", ["a"])).toBe("a (2)");
  const long = "é".repeat(300) + ".png";
  const first = safeFileName(long);
  const second = safeFileName(long, [first]);
  for (const name of [first, second]) {
    expect(utf8Length(name)).toBeLessThanOrEqual(CHAT_FILES.name);
    expect(name).toEndWith(".png");
    expect(safeFileName(name)).toBe(name);
  }
  expect(second).not.toBe(first);
});
