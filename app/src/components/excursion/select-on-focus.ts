import type { FocusEvent } from "react";

/**
 * Select an input's whole text when it is focused, so a name filled in for you can be kept as is
 * or replaced by just typing, without deleting it first. Selecting after the tap finishes keeps
 * iOS from moving the cursor and undoing the selection.
 */
export function selectOnFocus(event: FocusEvent<HTMLInputElement>): void {
  const input = event.currentTarget;
  window.setTimeout(() => input.select(), 0);
}
