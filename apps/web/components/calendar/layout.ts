// Anordnung überlappender Termine in einer Tagesspalte (Spalten je Überlappungsgruppe).
export interface Slot<T> { item: T; start: number; end: number; col: number; cols: number }

export function layoutDay<T>(items: { item: T; start: number; end: number }[]): Slot<T>[] {
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Slot<T>[] = [];
  let group: Slot<T>[] = [];
  let groupEnd = -1;
  const flush = () => {
    const cols = Math.max(1, ...group.map((g) => g.col + 1));
    group.forEach((g) => (g.cols = cols));
    out.push(...group);
    group = [];
  };
  for (const it of sorted) {
    const end = Math.max(it.end, it.start + 20);
    if (group.length && it.start >= groupEnd) { flush(); groupEnd = -1; }
    const used = new Set(group.filter((g) => g.end > it.start).map((g) => g.col));
    let col = 0;
    while (used.has(col)) col++;
    group.push({ ...it, end, col, cols: 1 });
    groupEnd = Math.max(groupEnd, end);
  }
  if (group.length) flush();
  return out;
}
