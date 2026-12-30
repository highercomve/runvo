import { ok, type PolicyRules, type Problem } from "../types";

export const policyRules: PolicyRules = {
  check(compiled, context) {
    const problems: Problem[] = [];
    const allowedImages = new Set(context.images);

    for (const { step, repair } of compiled.steps) {
      if (step.type === "script" && !allowedImages.has(step.image)) {
        problems.push({
          code: "not_allowed",
          text: `Image "${step.image}" is not approved`,
          at: { step: step.id, field: "image" },
        });
      }

      if (context.trust === "untrusted") {
        if (step.type !== "script" || repair) {
          problems.push({
            code: "not_allowed",
            text: repair
              ? `Step "${repair.of}" uses an agent to fix failures.`
              : `Step "${step.id}" cannot run from outside. Only script steps are allowed.`,
            at: { step: step.id, field: "type" },
          });
        }
        if (step.type !== "approval") {
          if (step.secrets && step.secrets.length > 0) {
            problems.push({
              code: "not_allowed",
              text: `Step "${step.id}" uses secrets.`,
              at: { step: step.id, field: "secrets" },
            });
          }
          if (step.tools && step.tools.length > 0) {
            problems.push({
              code: "not_allowed",
              text: `Step "${step.id}" uses a tool or login.`,
              at: { step: step.id, field: "tools" },
            });
          }
        }
      }
    }

    return problems.length > 0 ? { ok: false, problems } : ok(null);
  },
};
