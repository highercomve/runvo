import type { Footer, StepFooter } from "../types/tools";

export const DEFAULT_FOOTER: Footer = {
  template: "Written by Runvo · {pipeline} · step {step} · run {run}",
  comments: false,
  descriptions: false,
};

const invisible = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;

export const footerProblem =
  "Enter one line of up to 200 characters with Runvo and {run}, without invisible characters.";

export const validFooter = (template: string) =>
  [...template].length <= 200 &&
  !invisible.test(template.replaceAll(" ", "")) &&
  template.includes("Runvo") &&
  template.includes("{run}");

function plainName(name: string) {
  const safe = name
    .replace(/^-/, "－")
    .replace(/\bGH-(?=\d)/gi, (prefix) => prefix.replace("-", "－"))
    .replace(
      /\b[\da-f]{7,40}\b/gi,
      (hash) => String.fromCharCode(hash.charCodeAt(0) + 0xfee0) + hash.slice(1),
    );
  return [...safe]
    .map((char) => {
      if (invisible.test(char)) return " ";
      return /[!#&()*+./:<=>?@[\]\\_`{|}~%$]/.test(char)
        ? String.fromCharCode(char.charCodeAt(0) + 0xfee0)
        : char;
    })
    .join("");
}

export function footerLine(
  template: string,
  names: { pipeline: string; step: string; run: string },
) {
  return template
    .trim()
    .split(/(\{(?:pipeline|step|run)\})/g)
    .map((part) => {
      if (part === "{run}") return names.run;
      if (part === "{pipeline}") return plainName(names.pipeline);
      if (part === "{step}") return plainName(names.step);
      return plainName(part);
    })
    .join("")
    .replace(/^ +/, "");
}

export function stepFooter(
  footer: Footer | undefined,
  names: Parameters<typeof footerLine>[1],
): StepFooter | undefined {
  if (!footer || (!footer.comments && !footer.descriptions)) return;
  return {
    line: footerLine(footer.template, names),
    comments: footer.comments,
    descriptions: footer.descriptions,
  };
}

export const FOOTER_RUNNER_UPDATE = "Update the Runvo runner to use project footers.";
