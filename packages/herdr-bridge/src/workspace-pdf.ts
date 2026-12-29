import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

// Render only the requested page. No document bytes, scripts or embedded
// links go to the browser, and neither utility writes files to the project.
export async function renderPdfPage(full: string, raw: unknown) {
  const page = Number(raw);
  if (!/\.pdf$/i.test(full) || !Number.isSafeInteger(page) || page < 1) throw new Error("PDF 页码或路径无效");
  const stat = await lstat(full);
  if (!stat.isFile() || stat.size > 100 * 1024 * 1024) throw new Error("仅支持 100 MB 以内的 PDF 文件");
  const options = { timeout: 8000, maxBuffer: 12 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } };
  try {
    const info = await run("pdfinfo", [full], options);
    const pages = Number(/^Pages:\s+(\d+)/m.exec(info.stdout)?.[1]);
    if (!pages) throw new Error();
    const current = Math.min(page, pages);
    const image = await run("pdftoppm", ["-f", String(current), "-singlefile", "-scale-to", "1600", "-png", full],
      { ...options, encoding: "buffer" });
    return { page: current, pages, dataUrl: "data:image/png;base64," + image.stdout.toString("base64") };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error("PDF 预览需要本机安装 Poppler（pdfinfo 和 pdftoppm）");
    throw new Error("PDF 渲染失败，请检查文件是否加密或损坏");
  }
}
