/**
 * What a connect came back with, beyond its status. The callback puts it in
 * the address it returns to, and the screen makes a sentence of it. Only an
 * Instagram name and small numbers are read back, so a made-up link cannot put
 * its own words on the page.
 */
export type ConnectResult = {
  /** The Instagram account that came back. */
  name?: string;
  /** The account a Reconnect was for, when another one came back. */
  wanted?: string;
  /** It was connected already, and nobody had asked to renew it. */
  known?: boolean;
  /** It had expired, so nobody who wrote meanwhile was answered. */
  missed?: boolean;
  /** Automations that are back on with it, and those the plan has no room for. */
  restored?: number;
  overLimit?: number;
};

const INSTAGRAM_NAME = /^[A-Za-z0-9._]{1,30}$/;
const SMALL_NUMBER = /^[1-9]\d{0,3}$/;

export function connectResultQuery({ name, wanted, known, missed, restored, overLimit }: ConnectResult): Record<string, string> {
  return {
    ...(name ? { name } : {}),
    ...(wanted ? { wanted } : {}),
    ...(known ? { known: "1" } : {}),
    ...(missed ? { missed: "1" } : {}),
    ...(restored ? { back: String(restored) } : {}),
    ...(overLimit ? { held: String(overLimit) } : {}),
  };
}

export function readConnectResult(query: { get(key: string): string | null }): ConnectResult {
  const read = (key: string, pattern: RegExp) => {
    const value = query.get(key);
    return value && pattern.test(value) ? value : undefined;
  };
  const name = read("name", INSTAGRAM_NAME);
  const wanted = read("wanted", INSTAGRAM_NAME);
  const restored = read("back", SMALL_NUMBER);
  const overLimit = read("held", SMALL_NUMBER);
  return {
    ...(name ? { name } : {}),
    ...(wanted ? { wanted } : {}),
    ...(query.get("known") === "1" ? { known: true } : {}),
    ...(query.get("missed") === "1" ? { missed: true } : {}),
    ...(restored ? { restored: Number(restored) } : {}),
    ...(overLimit ? { overLimit: Number(overLimit) } : {}),
  };
}

/** What happened to the automations that its disconnect had paused. */
function describeAutomations({ restored = 0, overLimit = 0 }: ConnectResult): string {
  const sentences: string[] = [];
  if (restored === 1) sentences.push("The automation that stopped when it was disconnected is back on.");
  else if (restored > 1) sentences.push(`${restored} automations that stopped when it was disconnected are back on.`);
  if (overLimit > 0) {
    const subject = restored > 0 ? String(overLimit) : `${overLimit} ${overLimit === 1 ? "automation" : "automations"}`;
    sentences.push(overLimit === 1
      ? `${subject} stays off, because your plan has no room for it.`
      : `${subject} stay off, because your plan has no room for them.`);
  }
  return sentences.join(" ");
}

/** Null for a status that needs nothing but its usual text. */
export function describeInstagramReturn(status: string, result: ConnectResult): string | null {
  if (status === "different-account") {
    const signedInAs = result.name ? `@${result.name}` : "a different account";
    return result.wanted
      ? `Instagram signed you in as ${signedInAs}, so nothing was changed. To reconnect @${result.wanted}, press Reconnect again and sign in to Instagram as @${result.wanted}.`
      : `Instagram signed you in as ${signedInAs}, so nothing was changed. Press Reconnect again and sign in to Instagram as the account you want to reconnect.`;
  }
  if (status !== "connected") return null;
  const account = result.name ? `@${result.name}` : "Instagram";
  if (result.known) {
    return `${account} was connected already, so only its access was renewed. To add another account, press Connect another account and sign in to Instagram as that one.`;
  }
  if (result.missed) {
    return [
      `${account} is connected again. People who wrote while it was expired got no automatic reply, so check the Inbox and the Instagram app.`,
      describeAutomations(result),
    ].filter(Boolean).join(" ");
  }
  return `${account} is connected. ${describeAutomations(result) || "Your automations can use it now."}`;
}

export function describeFacebookReturn(status: string, result: ConnectResult): string | null {
  const automations = status === "connected" ? describeAutomations(result) : "";
  return automations ? `Facebook Page is connected and ready to reply to comments. ${automations}` : null;
}
