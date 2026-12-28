import { type Device, showHiddenChars } from "@runvo/screens";
import { useEffect, useId, useRef, useState } from "react";

export function RunText({ name, text, device }: { name: string; text: string; device: Device }) {
  const id = useId();
  const pre = useRef<HTMLPreElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const element = pre.current;
    if (!element) return;
    const measure = () => setLong(element.scrollHeight > 120);
    const resize = new ResizeObserver(measure);
    if (element.firstElementChild) resize.observe(element.firstElementChild);
    measure();
    return () => resize.disconnect();
  }, []);
  const copy = async () => {
    try {
      await device.copy(text);
      setNotice("Copied.");
    } catch {
      setNotice("Could not copy.");
    }
  };
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-sm font-medium break-all">{showHiddenChars(name)}</p>
      <pre
        id={id}
        ref={pre}
        className={`rounded px-2 whitespace-pre-wrap break-all text-xs leading-5 ${open ? "" : "max-h-[120px] overflow-hidden"}`}
        style={{ backgroundColor: "var(--surface-alt)" }}
      >
        <span className="block">{text ? showHiddenChars(text) : "(empty)"}</span>
      </pre>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button type="button" className="btn min-h-11" aria-label={`Copy ${showHiddenChars(name)}`} onClick={() => void copy()}>
          Copy
        </button>
        {long && (
          <button
            type="button"
            className="btn min-h-11"
            aria-label={`${open ? "Show less" : "Show all"} ${showHiddenChars(name)}`}
            aria-controls={id}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? "Show less" : "Show all"}
          </button>
        )}
        {notice && <span role="status">{notice}</span>}
      </div>
    </div>
  );
}
