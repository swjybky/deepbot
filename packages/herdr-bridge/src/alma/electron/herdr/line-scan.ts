// Reading a transcript that keeps growing, a line at a time, without ever
// holding the server's one thread for long. A Claude Code session's JSONL
// runs to gigabytes: reading one whole on a request froze the server for
// minutes (chats, screens and the GUI with it). A scan reads what was added
// since it last read; a little is read at once, more in the background a
// chunk at a time, while the caller makes do without it.

import fs from 'fs';

export interface LineScan<S> {
    offset: number;
    /** The line still being read: its parts so far, and where it starts. */
    rest: Buffer[];
    restAt: number;
    /** The scan began mid-line: what comes before the first newline is not a line. */
    midLine: boolean;
    state: S;
    /** Read up to the end once: the state is whole. */
    ready: boolean;
    /** A read in the background, while there is too much to read at once. */
    reading: Promise<void> | null;
}

/** Called with each whole line and where in the file it starts. */
export type OnLine<S> = (s: S, line: Buffer, at: number) => void;

export const CHUNK = 4 * 1024 * 1024;
/** At most this much is read on the caller's own turn; more in the background. */
export const READ_AT_ONCE = 8 * 1024 * 1024;

export interface ScanOptions {
    /** Where a new scan of a file this long begins (a line start, or mid-line). */
    startAt?: (fd: number, size: number) => number;
}

/**
 * The file's scan, read up to its end; null while it is first being read in
 * the background (or the file can't be read). A scan read whole once is
 * given while a later stretch is read in the background.
 */
export function scanLines<S>(cache: Map<string, LineScan<S>>, file: string, fresh: () => S, onLine: OnLine<S>, opts: ScanOptions = {}): LineScan<S> | null {
    let scan = cache.get(file);
    if (scan?.reading) return scan.ready ? scan : null;
    let fd: number;
    try {
        fd = fs.openSync(file, 'r');
    } catch {
        return null;
    }
    try {
        const size = fs.fstatSync(fd).size;
        // A file that shrank was written anew: read it from the start.
        if (!scan || size < scan.offset) {
            const from = opts.startAt?.(fd, size) ?? 0;
            scan = { offset: from, rest: [], restAt: from, midLine: from > 0, state: fresh(), ready: false, reading: null };
            cache.set(file, scan);
        }
        if (size - scan.offset > READ_AT_ONCE) {
            readInBackground(cache, file, scan, onLine);
            return scan.ready ? scan : null;
        }
        const buf = Buffer.alloc(Math.min(CHUNK, Math.max(size - scan.offset, 0)));
        while (scan.offset < size) {
            const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - scan.offset), scan.offset);
            if (n <= 0) break;
            foldChunk(scan, buf.subarray(0, n), onLine);
        }
        scan.ready = true;
        return scan;
    } catch {
        const kept = cache.get(file);
        return kept?.ready ? kept : null;
    } finally {
        fs.closeSync(fd);
    }
}

/** Resolves once the file's background read (if any) is over. */
export async function scanSettled<S>(cache: Map<string, LineScan<S>>, file: string): Promise<void> {
    await cache.get(file)?.reading;
}

/** Reads the rest of the file into `scan` a chunk at a time, letting the server answer between chunks. */
function readInBackground<S>(cache: Map<string, LineScan<S>>, file: string, scan: LineScan<S>, onLine: OnLine<S>): void {
    scan.reading = (async () => {
        let fh: fs.promises.FileHandle | undefined;
        try {
            fh = await fs.promises.open(file, 'r');
            const buf = Buffer.alloc(CHUNK);
            for (;;) {
                if (cache.get(file) !== scan) return;
                const { size } = await fh.stat();
                if (size < scan.offset) {
                    cache.delete(file); // written anew: the next read starts over
                    return;
                }
                if (scan.offset >= size) break;
                const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, size - scan.offset), scan.offset);
                if (bytesRead <= 0) break;
                foldChunk(scan, buf.subarray(0, bytesRead), onLine);
            }
            scan.ready = true;
        } catch {
            /* the next read tries again from where this one stopped */
        } finally {
            scan.reading = null;
            await fh?.close().catch(() => {});
        }
    })();
}

/** Hands the whole lines in `chunk` (read at the scan's offset) to `onLine`, and moves the offset past it. */
function foldChunk<S>(scan: LineScan<S>, chunk: Buffer, onLine: OnLine<S>): void {
    const base = scan.offset;
    scan.offset += chunk.length;
    let start = 0;
    for (let nl = chunk.indexOf(0x0a); nl >= 0; nl = chunk.indexOf(0x0a, start)) {
        const part = chunk.subarray(start, nl);
        const at = scan.rest.length ? scan.restAt : base + start;
        const line = scan.rest.length ? Buffer.concat([...scan.rest, part]) : part;
        scan.rest = [];
        start = nl + 1;
        if (scan.midLine) {
            scan.midLine = false;
            continue;
        }
        if (line.length) onLine(scan.state, line, at);
    }
    if (start < chunk.length) {
        if (!scan.rest.length) scan.restAt = base + start;
        // A copy: the chunk's buffer is read into again.
        scan.rest.push(Buffer.from(chunk.subarray(start)));
    }
}
