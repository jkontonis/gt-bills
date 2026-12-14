import { Fragment } from "react";
import { Check } from "lucide-react";
import { STEP_ORDER, STEP_TITLES, type StepId, type StepState } from "./reckonSteps";

const STATE_WORDS: Record<StepState, string> = { done: "Done", current: "Do this next", waiting: "Waiting" };

/** The id of a step's card on the page, so the strip at the top can jump to it. */
export const stepAnchor = (id: StepId) => `reckon-step-${id}`;

/**
 * One step of the Reckon set-up checklist: a numbered card that says where the step stands (done, do this next,
 * waiting on an earlier step) and holds that step's controls.
 *
 *   <Step id="connect" state={states.connect} summary="Connected since 3 Dec 2026, 2:15 pm"> ...buttons... </Step>
 *
 * `summary` is the one line under the title: what is in place, or what is being waited for.
 */
export function Step({ id, state, summary, children }: {
  id: StepId;
  state: StepState;
  summary?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const n = STEP_ORDER.indexOf(id) + 1;
  const titleId = `${stepAnchor(id)}-title`;
  return (
    <section
      id={stepAnchor(id)}
      aria-labelledby={titleId}
      className={`card p-4 sm:p-5 scroll-mt-20 ${state === "current" ? "border-accent ring-1 ring-accent/35" : ""}`}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-sm font-bold num ${
            state === "done" ? "border-ok/60 bg-ok/10 text-ok" : state === "current" ? "border-accent bg-accent text-accent-ink" : "border-line-2 text-muted"
          }`}
        >
          {state === "done" ? <Check size={15} strokeWidth={3} /> : n}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <h2 id={titleId} className={`font-semibold text-base ${state === "waiting" ? "text-ink-2" : "text-ink"}`}>
              <span className="sr-only">Step {n}: </span>{STEP_TITLES[id].title}
            </h2>
            <span className={`text-xs font-semibold uppercase tracking-wider ${state === "done" ? "text-ok" : state === "current" ? "text-accent-2" : "text-muted"}`}>
              {STATE_WORDS[state]}
            </span>
          </div>
          {summary && <p className="text-sm text-ink-2 mt-0.5 break-words">{summary}</p>}
          {children && <div className="mt-3 space-y-3">{children}</div>}
        </div>
      </div>
    </section>
  );
}

/**
 * The strip above the checklist: all five steps on one line, each lit by where it stands. Pressing one jumps to its
 * card. It is the PO tracker's stepper, so it scrolls sideways on a narrow screen.
 */
export function StepStrip({ states }: { states: Record<StepId, StepState> }) {
  return (
    <nav className="stepper pb-1" aria-label="The steps to set up Reckon">
      {STEP_ORDER.map((id, i) => {
        const state = states[id];
        return (
          <Fragment key={id}>
            {i > 0 && <span className={`link ${states[STEP_ORDER[i - 1]] === "done" ? "done" : ""}`} aria-hidden="true" />}
            <a
              href={`#${stepAnchor(id)}`}
              // "relative" keeps the hidden words for screen readers inside the step, so the strip scrolls and the page does not
              className={`step relative ${state === "waiting" ? "" : state}`}
              style={state === "done" ? ({ "--col": "var(--ok)" } as React.CSSProperties) : undefined}
              aria-current={state === "current" ? "step" : undefined}
              title={`${STEP_TITLES[id].title}: ${STATE_WORDS[state].toLowerCase()}`}
            >
              <span className="dot" aria-hidden="true" />
              {i + 1}. {STEP_TITLES[id].short}
              <span className="sr-only"> ({STATE_WORDS[state].toLowerCase()})</span>
            </a>
          </Fragment>
        );
      })}
    </nav>
  );
}
