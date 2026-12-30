import { showHiddenChars } from "@runvo/screens";

export function HelperLogLines({
  label,
  lines,
}: {
  label: string;
  lines: { key: string | number; text: string }[];
}) {
  return (
    <ul aria-label={label} className="space-y-1">
      {lines.map(({ key, text }) => (
        <li key={key}>
          <code className="whitespace-pre-wrap wrap-anywhere">{showHiddenChars(text)}</code>
        </li>
      ))}
    </ul>
  );
}
