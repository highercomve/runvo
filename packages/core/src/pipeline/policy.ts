import { ok, type PolicyRules, type Problem } from "../types";

export const policyRules: PolicyRules = {
  check(compiled, context) {
    const problems: Problem[] = [];
    const allowedImages = new Set(context.images);

    for (const { step } of compiled.steps) {
      if (step.type === "script" && !allowedImages.has(step.image)) {
        problems.push({
          code: "not_allowed",
          text: `Image "${step.image}" is not approved`,
          at: { step: step.id, field: "image" },
        });
      }

      if (context.trust === "untrusted") {
        if (step.type === "agent") {
          problems.push({
            code: "not_allowed",
            text: `Untrusted runs can't use agent step "${step.id}"`,
            at: { step: step.id, field: "type" },
          });
        }
        if (step.type !== "approval") {
          if (step.secrets && step.secrets.length > 0) {
            problems.push({
              code: "not_allowed",
              text: `Untrusted runs can't use secrets`,
              at: { step: step.id, field: "secrets" },
            });
          }
          if (step.tools && step.tools.length > 0) {
            problems.push({
              code: "not_allowed",
              text: `Untrusted runs can't use tools or logins`,
              at: { step: step.id, field: "tools" },
            });
          }
        }
      }
    }

    return problems.length > 0 ? { ok: false, problems } : ok(null);
  },
};
