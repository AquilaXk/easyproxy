import type { SyntheticEvent } from "react";

/**
 * Click props for a modal card that has no click action of its own. The card sits inside an
 * overlay whose backdrop dismisses on click, so a click that lands on the card must stop before
 * it reaches the overlay. This is a propagation guard, not an interactive control: keyboard
 * dismissal is Escape on the dialog and the backdrop's own dismiss button.
 */
export const modalCardClickGuard = {
  onClick: (event: SyntheticEvent): void => event.stopPropagation(),
};
