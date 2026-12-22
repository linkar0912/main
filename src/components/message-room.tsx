import { lengthNote } from "@/src/lib/meta/message-limits";

/** Under a text that goes out on Instagram: how much still fits once the limit is near, and what has to go above it. */
export function MessageRoom({ text, error }: { text: string; error?: string }) {
  const room = lengthNote(text);
  if (room?.over) return <small className="field-error">{room.text}</small>;
  if (error) return <small className="field-error" role="alert">{error}</small>;
  return room ? <small className="muted">{room.text}</small> : null;
}
