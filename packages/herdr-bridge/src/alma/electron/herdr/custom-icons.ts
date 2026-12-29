import fs from 'fs';
import path from 'path';
import { squareIcon } from './project-icon';

/**
 * The icons people chose for their workspaces (right-click a workspace card
 * → Change Icon…): kept in a file as small PNG data: URLs, by workspace id,
 * and served by GET /api/herdr/workspace-icons over the logo found in the
 * workspace's folder. The Go server reads and writes the same file
 * (server-go/internal/herdr/custom_icons.go).
 */
export class HerdrCustomIcons {
    private icons: Record<string, string>;

    constructor(private readonly file: string) {
        this.icons = HerdrCustomIcons.read(file);
    }

    all(): Record<string, string> {
        return { ...this.icons };
    }

    /**
     * Sets a workspace's icon from a data: URL (PNG, JPEG, WebP, SVG, ICO),
     * or forgets it for null. Returns the icon now kept; throws on a
     * picture that can't be read.
     */
    async set(workspaceId: string, image: string | null): Promise<string | null> {
        if (image == null || image === '') {
            delete this.icons[workspaceId];
            this.save();
            return null;
        }
        const m = /^data:[^,]*?(;base64)?,(.*)$/s.exec(image);
        if (!m) throw new Error('image must be a data: URL');
        const bytes = m[1] ? Buffer.from(m[2], 'base64') : Buffer.from(decodeURIComponent(m[2]), 'utf8');
        const png = await squareIcon(bytes);
        if (!png) throw new Error('image could not be read');
        const url = `data:image/png;base64,${png.toString('base64')}`;
        this.icons[workspaceId] = url;
        this.save();
        return url;
    }

    private save(): void {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify(this.icons));
        } catch {
            /* kept for this run only */
        }
    }

    private static read(file: string): Record<string, string> {
        try {
            const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
            const out: Record<string, string> = {};
            if (v && typeof v === 'object' && !Array.isArray(v)) {
                for (const [k, u] of Object.entries(v as Record<string, unknown>)) {
                    if (typeof u === 'string' && u.startsWith('data:image/')) out[k] = u;
                }
            }
            return out;
        } catch {
            return {};
        }
    }
}
