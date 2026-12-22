export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : value instanceof Date ? value.toISOString() : String(value);
  if (/^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

const COLUMNS = ["id", "requestId", "phase", "actorEmail", "action", "targetType", "targetId", "workspaceId", "reason", "errorCode", "origin", "createdAt"];
const line = (cells: unknown[]) => `${cells.map(csvCell).join(",")}\r\n`;

/** The CSV as it is read from the database. A read that fails breaks the download off, so a part never passes for the whole. */
export function auditCsvStream(batches: AsyncGenerator<Array<Record<string, unknown>>>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(line(COLUMNS))); },
    async pull(controller) {
      const next = await batches.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value.map((row) => line(COLUMNS.map((column) => row[column]))).join("")));
    },
    async cancel() { await batches.return(undefined); },
  });
}
