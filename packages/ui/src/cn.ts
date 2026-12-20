import { type CxOptions, cx } from "class-variance-authority";
import { twMerge } from "tailwind-merge";

/** Joins class names, letting a later Tailwind class override an earlier one it conflicts with. */
export function cn(...inputs: CxOptions) {
  return twMerge(cx(inputs));
}
