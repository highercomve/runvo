/**
 * What people read about a failed step: the script's own words, or else the reason. The quotes say
 * that a script wrote it, so it can't pass for a reason of Runvo.
 */
export function failureText({
  reason,
  words,
}: {
  reason?: string;
  words?: string;
}): string | undefined {
  return words === undefined ? reason : `“${words}”`;
}
