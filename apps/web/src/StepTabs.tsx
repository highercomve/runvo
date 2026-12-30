import { type ReactNode, useId, useState } from "react";

export function StepTabs({
  kind,
  activity,
  log,
  given,
}: {
  kind: "agent" | "script";
  activity?: ReactNode;
  log: ReactNode;
  given: ReactNode;
}) {
  const id = useId();
  const tabs = kind === "agent" ? ["Activity", "Raw log", "Given"] : ["Raw log", "Given"];
  const panels = kind === "agent" ? [activity, log, given] : [log, given];
  const [selected, select] = useState(0);
  return (
    <div className="min-w-0 space-y-3">
      <div
        className="flex flex-wrap gap-2"
        role="tablist"
        aria-label={kind === "agent" ? "Agent step view" : "Script step view"}
      >
        {tabs.map((name, index) => (
          <button
            key={name}
            id={`${id}-tab-${index}`}
            type="button"
            role="tab"
            tabIndex={selected === index ? 0 : -1}
            aria-selected={selected === index}
            aria-controls={`${id}-panel-${index}`}
            className={`btn text-xs min-h-11 sm:min-h-[34px] ${selected === index ? "btn-primary" : ""}`}
            onClick={() => select(index)}
            onKeyDown={(event) => {
              const next = {
                ArrowLeft: (index + tabs.length - 1) % tabs.length,
                ArrowRight: (index + 1) % tabs.length,
                Home: 0,
                End: tabs.length - 1,
              }[event.key];
              if (next === undefined) return;
              event.preventDefault();
              select(next);
              event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
            }}
          >
            {name}
          </button>
        ))}
      </div>
      {panels.map((panel, index) => (
        <div
          key={tabs[index]}
          id={`${id}-panel-${index}`}
          role="tabpanel"
          aria-labelledby={`${id}-tab-${index}`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Some tab panels have only text and need a keyboard stop.
          tabIndex={0}
          hidden={selected !== index}
          className="min-w-0"
        >
          {selected === index ? panel : null}
        </div>
      ))}
    </div>
  );
}
