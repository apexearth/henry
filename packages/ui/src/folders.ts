// Path arithmetic for the files pane's "+ folder" (FolderAdder), on whatever separators the
// daemon's machine uses.

/** A path without its trailing separators, a bare root left as it is. */
export const trimEnd = (p: string): string => (p.length > 1 && !/^[A-Za-z]:[\\/]$/.test(p) ? p.replace(/[\\/]+$/, "") : p);

/** The folder a path is in, with its trailing separator: what the adder opens on. */
export function besideOf(path: string): string {
  const p = path.replace(/[\\/]+$/, "");
  const cut = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return cut < 0 ? "" : p.slice(0, cut + 1);
}

/** What is typed, as the folder being looked in and the start of a name within it. */
export function splitTyped(text: string): { dir: string; part: string } {
  const cut = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
  return cut < 0 ? { dir: "", part: text } : { dir: text.slice(0, cut + 1), part: text.slice(cut + 1) };
}

/** The folders to offer: names starting with what is typed, then names containing it. Dot
 * folders only once a dot is typed. */
export function offer(dirs: string[], part: string): string[] {
  const want = part.toLowerCase();
  const seen = dirs.filter((d) => want.startsWith(".") || !d.startsWith("."));
  if (!want) return seen;
  const low = seen.map((d) => [d, d.toLowerCase()] as const);
  return [...low.filter(([, l]) => l.startsWith(want)), ...low.filter(([, l]) => !l.startsWith(want) && l.includes(want))].map(([d]) => d);
}
