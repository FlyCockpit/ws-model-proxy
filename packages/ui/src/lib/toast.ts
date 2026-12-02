import { createElement, Fragment } from "react";
import { sileo } from "sileo";

import { clearToastActions, registerToastAction, ToastAction } from "../components/toast-action";

type ToastOptions = {
  duration?: number;
  action?: {
    label: string;
    onClick: () => void;
  };
};

// sileo keys toasts by `id` and defaults every one to "sileo-default", so a
// second toast replaces (morphs into) the first: two messages merge into one
// blob and the first is lost. Each toast gets its own id, so they stack.
let toastCount = 0;
const nextToastId = () => `toast-${++toastCount}`;

// The pill is one line inside sileo's fixed 350px SVG (`--sileo-width`).
// globals.css caps the title row and ends a longer title with an ellipsis, so
// a title that does not fit also goes in the description, which sileo expands
// under the pill. While expanded the cut-off title is hidden (globals.css), so
// the text shows once, and it does not collapse on its own before it leaves
// (moving the pointer away or a newer toast still collapses it). Whether it fits depends on the glyphs and the root font size
// (the app scales up on large screens), not on a character count, so measure
// it at the title's font. Where nothing can be measured (tests without canvas)
// a length rule stands in.
const SILEO_WIDTH_PX = 350;
const PILL_MAX_CHARS = 40;
/** The title of a toast whose description holds the whole message (globals.css). */
const REPEATED_TITLE_CLASS = "toast-title-repeated";

/** Room for the title: the pill minus sileo's 10px padding, the 24px badge,
 *  the header's 0.5rem padding on each side and the 0.5rem gap (all at `rootPx`). */
export function pillTitleBudget(rootPx: number): number {
  return SILEO_WIDTH_PX - 10 - 24 - rootPx * 1.5;
}

type TitleMeasure = (message: string) => { width: number; budget: number } | null;

let measureContext: CanvasRenderingContext2D | null | undefined;
const measureTitle: TitleMeasure = (message) => {
  if (typeof document === "undefined") return null;
  if (measureContext === undefined) {
    try {
      measureContext = document.createElement("canvas").getContext("2d");
    } catch {
      measureContext = null;
    }
  }
  if (!measureContext) return null;
  const rootPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const family = getComputedStyle(document.body).fontFamily || "sans-serif";
  // sileo's title: 0.825rem, weight 500.
  measureContext.font = `500 ${0.825 * rootPx}px ${family}`;
  return { width: measureContext.measureText(message).width, budget: pillTitleBudget(rootPx) };
};

/** True when the message would be cut off in the pill. A 5% margin covers
 *  sub-pixel and font-loading differences. Exported for the tests. */
export function titleOverflowsPill(message: string, measure: TitleMeasure = measureTitle): boolean {
  const measured = measure(message);
  if (!measured) return message.length > PILL_MAX_CHARS;
  return measured.width > measured.budget * 0.95;
}

function createToastMethod(method: "success" | "error" | "info" | "warning") {
  return (message: string, options?: ToastOptions): string => {
    const id = nextToastId();
    const overflowing = titleOverflowsPill(message);
    const action = options?.action;
    if (action && typeof window !== "undefined") {
      registerToastAction(id, action.onClick);
    }
    const actionElement = action
      ? createElement(ToastAction, {
          id,
          state: method,
          title: message,
          label: action.label,
          onClick: action.onClick,
        })
      : null;
    const description = actionElement
      ? overflowing
        ? createElement(Fragment, null, message, actionElement)
        : actionElement
      : overflowing
        ? message
        : undefined;
    sileo[method]({
      id,
      title: message,
      ...(description !== undefined ? { description } : {}),
      ...(overflowing
        ? {
            styles: { title: REPEATED_TITLE_CLASS },
            // sileo limits this to the toast's duration (its default collapses 2 s earlier).
            autopilot: { collapse: Number.POSITIVE_INFINITY },
          }
        : {}),
      ...(options?.duration != null ? { duration: options.duration } : {}),
    } as Parameters<typeof sileo.show>[0]);
    return id;
  };
}

export const toast = {
  success: createToastMethod("success"),
  error: createToastMethod("error"),
  info: createToastMethod("info"),
  warning: createToastMethod("warning"),
  dismiss: sileo.dismiss,
  clear: (position?: Parameters<typeof sileo.clear>[0]) => {
    clearToastActions();
    sileo.clear(position);
  },
};
