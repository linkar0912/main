import { act, fireEvent } from "@testing-library/react";

/**
 * A press the way Safari (and every browser on an iPhone) delivers it: a
 * pressed button never takes focus, so whatever had it loses it to the page,
 * and only then does the click arrive. jsdom's own fireEvent.click moves no
 * focus at all, which hides controls that cancel themselves on blur.
 */
export function safariClick(element: HTMLElement) {
  fireEvent.pointerDown(element);
  fireEvent.mouseDown(element);
  act(() => {
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) document.activeElement.blur();
  });
  fireEvent.pointerUp(element);
  fireEvent.mouseUp(element);
  fireEvent.click(element);
}
