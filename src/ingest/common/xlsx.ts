/**
 * Minimal .xlsx → rows reader (first worksheet) using the system `unzip`; no parsing dependency.
 * Used by the seeding data-prep script and the tennis-data results adapter.
 */
function unzipEntry(file: string, entry: string): string {
  const p = Bun.spawnSync(["unzip", "-p", file, entry]);
  return p.exitCode === 0 ? p.stdout.toString() : "";
}
const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

function colIndex(ref: string): number {
  const letters = ref.replace(/\d+/g, "");
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function readXlsx(file: string): string[][] {
  const shared = [...unzipEntry(file, "xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    decode([...m[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")),
  );
  const sheet = unzipEntry(file, "xl/worksheets/sheet1.xml");
  const rows: string[][] = [];
  for (const rm of sheet.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const cm of rm[1]!.matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1]!;
      const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1];
      const type = /t="(\w+)"/.exec(attrs)?.[1];
      const inner = cm[2] ?? "";
      let v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? "";
      if (type === "s") v = shared[Number(v)] ?? "";
      else if (type === "inlineStr") v = decode(/<t[^>]*>([\s\S]*?)<\/t>/.exec(inner)?.[1] ?? "");
      else v = decode(v);
      if (ref) row[colIndex(ref)] = v;
    }
    rows.push(Array.from(row, (x) => x ?? ""));
  }
  return rows;
}

/** Excel serial date → yyyy-mm-dd */
export function excelDate(serial: string): string {
  const n = Number(serial);
  if (!Number.isFinite(n)) return serial;
  return new Date(Math.round((n - 25569) * 86_400_000)).toISOString().slice(0, 10);
}
