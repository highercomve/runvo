import { expect, test } from "bun:test";
import { compileSecretMask, secretForms } from "@runvo/core";
import { makeMask } from "./mask";

test("raw, JSON, base64, base64url, hex, URL and compact forms are hidden", () => {
  const value = 'päss word "x"';
  const bytes = Buffer.from(value);
  const url = encodeURIComponent(value);
  const forms = [
    value,
    JSON.stringify(value).slice(1, -1),
    bytes.toString("base64"),
    bytes.toString("base64url"),
    bytes.toString("hex"),
    bytes.toString("hex").toUpperCase(),
    url,
    url.replace(/%[0-9A-F]{2}/g, (part) => part.toLowerCase()),
    value.replace(/\s/g, ""),
  ];
  const mask = makeMask([value]);
  for (const form of forms) expect(mask.text(`before ${form} after`)).not.toContain(form);
  const joined = Buffer.concat([Buffer.from("A"), bytes, Buffer.from("Z")]).toString("base64");
  expect(mask.text(joined)).not.toBe(joined);
  const shifted = Buffer.concat([Buffer.from("AB"), bytes, Buffer.from("Z")]).toString("base64");
  expect(mask.text(shifted)).not.toBe(shifted);
});

test("a 6000-line secret has a bounded matcher and masks each long line", () => {
  const value = Array.from({ length: 6000 }, (_, i) => `line-${String(i).padStart(6, "0")}`).join(
    "\n",
  );
  const mask = makeMask([value]);
  expect(mask.text(`before ${value} after`)).not.toContain("line-005999");
  expect(mask.text("line-000123")).toBe("*".repeat(11));
});

test("Python JSON Unicode escapes and base64 of JSON are hidden", () => {
  const value = "päss秘密";
  const json = JSON.stringify(value).replace(
    /[^\x20-\x7E]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  const mask = makeMask([value]);
  expect(mask.text(json)).not.toContain(json);
  expect(mask.text(Buffer.from(json).toString("base64"))).not.toContain(
    Buffer.from(json).toString("base64"),
  );
});

test("a piece is given away as soon as no secret can begin in it", () => {
  const stream = makeMask(["open-sesame", "open"]).stream();
  stream.add("a door");
  expect(stream.take()).toBe("a door");
  expect(stream.take()).toBeUndefined();
  stream.add("it is ope");
  expect(stream.take()).toBeUndefined();
  stream.add("n-ses");
  expect(stream.take()).toBe("it is ***");
  expect(stream.take()).toBeUndefined();
  stream.add("ame!");
  expect([stream.take(), stream.take()]).toEqual(["*****", "***!"]);
  stream.add("say ope");
  stream.end();
  expect(stream.take()).toBe("say ope");
});

test("a piece that may not wait hides what could begin a secret, and the rest of the secret after it", () => {
  const stream = makeMask(["open-sesame"]).stream();
  stream.add("it is open-");
  stream.hide();
  expect(stream.take()).toBe("it is *****");
  stream.add("sesame, go in");
  expect(stream.take()).toBe("******, go in");
});

test("however a text is cut, the pieces together are what the whole would be", () => {
  const mask = makeMask(["abcabd", "bca", "dabcab-x", "line one\nline two"]);
  const text = "abcabcabd dabcab-xabcabline oneline two bcbca abcab";
  for (let seed = 1; seed < 500; seed++) {
    const stream = mask.stream();
    let got = "";
    for (let at = 0, step = seed; at < text.length; step++) {
      const size = (step * seed) % 7 || step % 2;
      stream.add(text.slice(at, at + size));
      at += size;
      for (let piece = stream.take(); piece !== undefined; piece = stream.take()) got += piece;
    }
    stream.end();
    for (let piece = stream.take(); piece !== undefined; piece = stream.take()) got += piece;
    expect(got).toBe(mask.text(text));
  }
  expect(mask.text("line oneline two")).toBe("*".repeat(16));
});

test("a value that a program broke into lines is hidden, and the line ends stay", () => {
  const value = "a-long-token-".repeat(7);
  const wrapped = Buffer.from(value).toString("base64").replace(/.{76}/g, "$&\n");
  expect(wrapped.split("\n").length).toBe(2);
  expect(makeMask([value]).text(`it is\r\n${wrapped}\n`)).toBe(
    `it is\r\n${wrapped.replace(/[^\n]/g, "*")}\n`,
  );
});

test("a short secret that is printed very often costs no more than its text", () => {
  const stream = makeMask(["ab12"]).stream();
  const line = "ab12 ".repeat(200);
  for (let i = 0; i < 3000; i++) stream.add(line);
  const begin = performance.now();
  let taken = 0;
  while (stream.take() === "**** ".repeat(200)) taken++;
  expect(taken).toBe(3000);
  expect(performance.now() - begin).toBeLessThan(2000);
});

test("vault JSON masks extracted fields and their encoded forms", () => {
  const token = `fixture+" ${crypto.randomUUID()}`;
  const code = 42_764_913;
  const mask = makeMask([JSON.stringify({ TOKEN: token, CODE: code })]);
  const forms = [
    token,
    encodeURIComponent(token),
    Buffer.from(token).toString("base64"),
    String(code),
  ];
  for (const form of forms) expect(mask.text(form)).toBe("*".repeat(form.length));
});

test("separate completed chunks hide both halves of a printed value", () => {
  const value = `fixture+${crypto.randomUUID()}`;
  const print = compileSecretMask(secretForms([value])).fragments();
  const left = value.slice(0, 12);
  const right = value.slice(12);
  expect(print(`First ${left}\n`)).toBe(`First ${"*".repeat(left.length)}\n`);
  expect(print(`${right} after!`)).toBe(`${"*".repeat(right.length)} after!`);
});
