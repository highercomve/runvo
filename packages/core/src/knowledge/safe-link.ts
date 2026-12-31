const SAFE_LINK =
  /^(?:https?:\/\/[^\s<>"{}|\\^`[\]]+|mailto:[^\s<>"{}|\\^`[\]@]+@[^\s<>"{}|\\^`[\]]+)$/i;

/** Returns the URL only when it uses a safe scheme (http, https, mailto); otherwise undefined. */
export function safeHref(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_LINK.test(trimmed)) return undefined;
  return trimmed;
}
