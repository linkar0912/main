/**
 * Hears Back and Forward before Next's router does, so that a press can close
 * a window, go one step back in a form, or be held up by a question about
 * unsaved work.
 *
 * Listening in the capture phase is not enough. The event is sent to the
 * window itself, and there Chrome knows no phases: it runs the listeners in
 * the order they were added. So the one listener below is added before the app
 * starts (instrumentation-client.ts), and the ones that want to come first are
 * asked from there.
 */
type Listener = (event: PopStateEvent) => void;

const listeners: Listener[] = [];

function onPopState(event: PopStateEvent): void {
  for (const listener of [...listeners]) listener(event);
}

if (typeof window !== "undefined") window.addEventListener("popstate", onPopState, true);

/** `ahead` puts it before the others. Returns what takes it away again. */
export function beforeRouter(listener: Listener, { ahead = false }: { ahead?: boolean } = {}): () => void {
  if (ahead) listeners.unshift(listener);
  else listeners.push(listener);
  return () => {
    const index = listeners.indexOf(listener);
    if (index >= 0) listeners.splice(index, 1);
  };
}
