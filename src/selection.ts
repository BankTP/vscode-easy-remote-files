/** Off uploads nothing; "selected" only what was turned on; "all" everything that was not turned off. */
export type Mode = 'off' | 'selected' | 'all';

/** What a target uploads on save. Paths are relative to the workspace folder, with forward slashes; '' is the folder itself. */
export interface Selection {
  mode: Mode;
  /** Files and folders turned on. */
  on: string[];
  /** Files and folders turned off inside something that is on. */
  off: string[];
}

export const NOTHING: Selection = { mode: 'off', on: [], off: [] };

const contains = (parent: string, child: string) => parent === '' || child === parent || child.startsWith(`${parent}/`);

/** The closest file or folder that was turned on or off decides. */
export function isOn({ mode, on, off }: Selection, path: string): boolean {
  if (mode === 'off') return false;
  const closest = (list: string[]) => list.reduce((best, p) => (contains(p, path) ? Math.max(best, p.length) : best), -1);
  const yes = closest(on);
  const no = closest(off);
  return yes === no ? mode === 'all' : yes > no;
}

/** Turns a file or folder, with everything in it, on or off. */
export function turn(selection: Selection, path: string, value: boolean): Selection {
  const outside = (list: string[]) => list.filter((p) => !contains(path, p));
  const next: Selection = {
    mode: value && selection.mode === 'off' ? 'selected' : selection.mode,
    on: outside(selection.on),
    off: outside(selection.off),
  };
  if (next.mode !== 'off' && isOn(next, path) !== value) (value ? next.on : next.off).push(path);
  return next;
}

/** Follows a file or folder that was renamed or moved. */
export function move(selection: Selection, from: string, to: string): Selection {
  const moved = (list: string[]) => list.map((p) => (contains(from, p) ? to + p.slice(from.length) : p));
  return { ...selection, on: moved(selection.on), off: moved(selection.off) };
}
