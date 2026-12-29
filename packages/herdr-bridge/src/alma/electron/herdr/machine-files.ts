/**
 * Another of hc's machines' folders and files, read there through
 * machine.exec (a POSIX shell): one line lists a folder, one prints a file.
 * The dock of a chat whose pane runs on that machine shows them
 * (GET /api/herdr/machine/list and /read in index.ts; Go: machine_files.go).
 */

/** The most of a file one read carries. */
export const MACHINE_READ_MAX = 8 << 20;

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Lists dir's entries, NUL-separated, each "d/" or "f/" then the name; exit 3 when dir can't be entered. */
export function machineListScript(dir: string): string {
    return (
        `cd -- ${shq(dir)} 2>/dev/null || exit 3\n` +
        `for f in * .[!.]* ..?*; do\n` +
        `  [ -e "$f" ] || [ -L "$f" ] || continue\n` +
        `  if [ -d "$f" ]; then printf 'd/%s\\0' "$f"; else printf 'f/%s\\0' "$f"; fi\n` +
        `done | head -c 1048576\n`
    );
}

/** Prints file p; exit 3 when it is not a file, 4 when it is larger than max. */
export function machineReadScript(p: string, max: number): string {
    const f = shq(p);
    return `[ -f ${f} ] || exit 3\n` + `n=$(wc -c < ${f} | tr -d ' ')\n` + `[ "$n" -le ${max} ] || exit 4\n` + `cat -- ${f}\n`;
}

export interface MachineEntry {
    name: string;
    dir: boolean;
}

/** machineListScript's output: folders first, then files, each by name. */
export function parseMachineList(out: Buffer): MachineEntry[] {
    const list: MachineEntry[] = [];
    for (const rec of out.toString('utf8').split('\0')) {
        if (rec.length < 3 || rec[1] !== '/') continue;
        list.push({ name: rec.slice(2), dir: rec[0] === 'd' });
    }
    const lower = (s: string) => s.toLowerCase();
    list.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : lower(a.name) < lower(b.name) ? -1 : lower(a.name) > lower(b.name) ? 1 : 0));
    return list;
}
