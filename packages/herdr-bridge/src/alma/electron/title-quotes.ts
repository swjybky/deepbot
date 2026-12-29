/**
 * unquoteTitle drops the quotes a model put around a whole title, and only
 * those: a quoted term inside keeps both its quotes (`Fix "foo"`), as does
 * an apostrophe at either end (`users'`). After T3Code #37499.
 */
export function unquoteTitle(raw: string): string {
    const s = raw.trim();
    const pairs: Record<string, string> = { '"': '"', "'": "'", '“': '”', '‘': '’', '「': '」', '`': '`' };
    const open = s.charAt(0);
    const close = pairs[open];
    if (s.length >= 2 && close && s.endsWith(close)) {
        const inner = s.slice(1, -1);
        // `"a" and "b"` is two quoted terms, not one quoted title.
        if (!inner.includes(open) && !inner.includes(close)) {
            return inner.trim();
        }
    }
    return s;
}
