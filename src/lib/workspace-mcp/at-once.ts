/**
 * How much Claude does at the same moment. A single tool call can be a dozen
 * database statements, and they come from the same pool as everybody's pages:
 * so many calls run at a time, the others wait their turn. The limit is for a
 * person, whichever of their keys they use, and for all of them together.
 */
export const AT_ONCE = { perPerson: 4, inAll: 8, waitingPerPerson: 40, longestWaitMs: 20_000 } as const;

type Waiting = { person: string; answer: (mayStart: boolean) => void };

const running = new Map<string, number>();
let runningInAll = 0;
let waiting: Waiting[] = [];

function startNext(): void {
  for (const next of [...waiting]) {
    if (runningInAll >= AT_ONCE.inAll) return;
    const theirs = running.get(next.person) ?? 0;
    if (theirs >= AT_ONCE.perPerson) continue;
    waiting = waiting.filter((one) => one !== next);
    running.set(next.person, theirs + 1);
    runningInAll += 1;
    next.answer(true);
  }
}

function finished(person: string): void {
  const left = (running.get(person) ?? 1) - 1;
  if (left > 0) running.set(person, left);
  else running.delete(person);
  runningInAll -= 1;
  startNext();
}

/** Does the work when it is its turn. Null: too much was waiting already, or it waited too long, and nothing was done. */
export async function inTurn<T>(person: string, work: () => Promise<T>): Promise<{ done: T } | null> {
  if (waiting.filter((one) => one.person === person).length >= AT_ONCE.waitingPerPerson) return null;
  let timer: NodeJS.Timeout | undefined;
  const mayStart = await new Promise<boolean>((answer) => {
    const mine: Waiting = { person, answer };
    waiting.push(mine);
    startNext();
    if (waiting.includes(mine)) {
      timer = setTimeout(() => {
        waiting = waiting.filter((one) => one !== mine);
        answer(false);
      }, AT_ONCE.longestWaitMs);
    }
  });
  clearTimeout(timer);
  if (!mayStart) return null;
  try {
    return { done: await work() };
  } finally {
    finished(person);
  }
}
