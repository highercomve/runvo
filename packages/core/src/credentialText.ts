const credential =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:ghp_|github_pat_|glpat-|sk-|xoxb-)[A-Za-z0-9_.-]{8,}|\bAKIA[A-Z0-9]{16}\b|\bpassword[ \t]*:[ \t]*([^\r\n]+?)(?=\r?\n|$)/gi;

export const credentialInText = (text: string) => text.match(credential)?.[0];
export const withoutCredentials = (text: string) => text.replace(credential, "");
