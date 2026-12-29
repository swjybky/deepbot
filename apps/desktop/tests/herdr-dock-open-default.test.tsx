import { expect, open, test } from "nsh/test";
import {
  buildWorkspaceFileMenuItems,
  evaluateWorkspaceDefaultApp,
  OPEN_WITH_DEFAULT_APP_LABEL,
  openWorkspaceFileWithDefaultApp,
  resolveWorkspaceLocalFilePath,
  type WorkspaceFileMenuActions,
  type WorkspaceFileTarget,
} from "../ui/features/herdr/dock/herdr-file-menu";
import { setLocalFileSource } from "../ui/services/local-file";
import { dismissFeedback, feedbackEntries } from "../ui/state/feedback";

const desktop = { width: 900, height: 640, platform: "linux" as const };

function clearFeedback() {
  for (const entry of [...feedbackEntries()]) dismissFeedback(entry.id);
}

function noopActions(opened: WorkspaceFileTarget[]): WorkspaceFileMenuActions {
  return {
    create: () => {},
    mkdir: () => {},
    copyItem: () => {},
    cutItem: () => {},
    paste: () => {},
    rename: () => {},
    copyRelativePath: () => {},
    copyAbsolutePath: () => {},
    openWithDefaultApp: target => opened.push(target),
    revealInFileManager: () => {},
    remove: () => {},
  };
}

function menuLabels(items: ReturnType<typeof buildWorkspaceFileMenuItems>): string[] {
  return items
    .filter((item): item is Exclude<typeof item, false> => Boolean(item))
    .map(item => ("label" in item ? item.label : "---"));
}

test("workspace file default-app evaluator handles local files, directories, symlinks, remote targets and failure notices", async () => {
  clearFeedback();
  const opened: string[] = [];
  const cwd = "/tmp/herdr-ws";
  setLocalFileSource({
    probe: path => {
      if (path === `${cwd}/src/main.ts` || path === `${cwd}/notes` || path === `${cwd}/archive.bin`) {
        return { accessible: true, resolvedPath: path, entryType: "file" };
      }
      if (path === `${cwd}/link-to-dir`) {
        return { accessible: true, resolvedPath: "/tmp/other-dir", entryType: "directory" };
      }
      if (path === `${cwd}/denied.pdf`) {
        return { accessible: false, errorCode: "permission_denied", message: "没有权限访问该文件" };
      }
      return { accessible: false, errorCode: "not_found", message: "本机找不到该文件" };
    },
    openWithDefaultApp: async path => {
      opened.push(path);
      if (path === `${cwd}/archive.bin`) {
        return { ok: false, errorCode: "launch_failed", message: "系统未能使用默认应用打开该文件，请检查默认应用设置" };
      }
      return { ok: true, resolvedPath: path };
    },
  });

  try {
    expect(resolveWorkspaceLocalFilePath({ cwd, id: "src/main.ts", isDirectory: false, isRemote: false })).toBe(`${cwd}/src/main.ts`);
    expect(resolveWorkspaceLocalFilePath({ cwd: "D:\\proj", id: "src/main.ts", isDirectory: false, isRemote: false })).toBe("D:\\proj\\src\\main.ts");
    expect(resolveWorkspaceLocalFilePath({ cwd, id: "", isDirectory: true, isRemote: false })).toBe(null);
    expect(resolveWorkspaceLocalFilePath({ cwd, id: "src", isDirectory: true, isRemote: false })).toBe(null);
    expect(resolveWorkspaceLocalFilePath({ cwd, id: "src/main.ts", isDirectory: false, isRemote: true })).toBe(null);
    expect(resolveWorkspaceLocalFilePath({ cwd: "", id: "src/main.ts", isDirectory: false, isRemote: false })).toBe(null);

    expect(evaluateWorkspaceDefaultApp({ cwd, id: "src/main.ts", isDirectory: false, isRemote: false })).toEqual({
      allowed: true,
      path: `${cwd}/src/main.ts`,
    });
    expect(evaluateWorkspaceDefaultApp({ cwd, id: "notes", isDirectory: false, isRemote: false })).toEqual({
      allowed: true,
      path: `${cwd}/notes`,
    });
    expect(evaluateWorkspaceDefaultApp({ cwd, id: "src", isDirectory: true, isRemote: false })).toEqual({
      allowed: false,
      reason: "directory",
    });
    expect(evaluateWorkspaceDefaultApp({ cwd, id: "link-to-dir", isDirectory: false, isRemote: false })).toEqual({
      allowed: false,
      reason: "directory",
    });
    expect(evaluateWorkspaceDefaultApp({ cwd, id: "src/main.ts", isDirectory: false, isRemote: true })).toEqual({
      allowed: false,
      reason: "remote",
    });
    expect(evaluateWorkspaceDefaultApp({ cwd, id: "missing.txt", isDirectory: false, isRemote: false })).toMatchObject({
      allowed: false,
      reason: "inaccessible",
      message: "本机找不到该文件",
    });
    expect(evaluateWorkspaceDefaultApp({ cwd, id: "denied.pdf", isDirectory: false, isRemote: false })).toMatchObject({
      allowed: false,
      reason: "inaccessible",
      message: "没有权限访问该文件",
    });

    const selectedTargets: WorkspaceFileTarget[] = [];
    const fileItems = buildWorkspaceFileMenuItems(
      { cwd, id: "src/main.ts", isDirectory: false, isRemote: false },
      { dir: "src", canPaste: false },
      noopActions(selectedTargets),
    );
    const labels = menuLabels(fileItems);
    expect(labels.indexOf(OPEN_WITH_DEFAULT_APP_LABEL)).toBe(labels.indexOf("在文件管理器中打开") - 1);

    const dirItems = buildWorkspaceFileMenuItems(
      { cwd, id: "src", isDirectory: true, isRemote: false },
      { dir: "src", canPaste: false },
      noopActions(selectedTargets),
    );
    expect(menuLabels(dirItems).includes(OPEN_WITH_DEFAULT_APP_LABEL)).toBe(false);

    const remoteItems = buildWorkspaceFileMenuItems(
      { cwd, id: "src/main.ts", isDirectory: false, isRemote: true },
      { dir: "src", canPaste: false },
      noopActions(selectedTargets),
    );
    expect(menuLabels(remoteItems).includes(OPEN_WITH_DEFAULT_APP_LABEL)).toBe(false);

    // Direct open succeeds for accessible local file.
    expect(await openWorkspaceFileWithDefaultApp({ cwd, id: "src/main.ts", isDirectory: false, isRemote: false })).toBe(true);
    expect(opened).toEqual([`${cwd}/src/main.ts`]);
    expect(feedbackEntries()).toHaveLength(0);

    // Remote file refuses to invoke local opener and surfaces a clear error.
    expect(await openWorkspaceFileWithDefaultApp({ cwd, id: "src/main.ts", isDirectory: false, isRemote: true })).toBe(false);
    expect(opened).toEqual([`${cwd}/src/main.ts`]);
    expect(feedbackEntries().at(-1)?.value).toMatchObject({
      level: "error",
      message: "远端电脑上的文件无法使用本机默认应用打开",
    });

    // Missing, permission-denied, and launch-failed targets report clear errors.
    clearFeedback();
    expect(await openWorkspaceFileWithDefaultApp({ cwd, id: "missing.txt", isDirectory: false, isRemote: false })).toBe(false);
    expect(feedbackEntries().at(-1)?.value).toMatchObject({ level: "error", message: "本机找不到该文件" });

    clearFeedback();
    expect(await openWorkspaceFileWithDefaultApp({ cwd, id: "denied.pdf", isDirectory: false, isRemote: false })).toBe(false);
    expect(feedbackEntries().at(-1)?.value).toMatchObject({ level: "error", message: "没有权限访问该文件" });

    clearFeedback();
    expect(await openWorkspaceFileWithDefaultApp({ cwd, id: "archive.bin", isDirectory: false, isRemote: false })).toBe(false);
    expect(feedbackEntries().at(-1)?.value).toMatchObject({
      level: "error",
      message: "系统未能使用默认应用打开该文件，请检查默认应用设置",
    });
  } finally {
    clearFeedback();
    setLocalFileSource(undefined);
  }
});

test("HerdrDockFiles right-click menu opens accessible local files of any type, hides non-files, and shows error feedback on failure", async () => {
  const cwd = "/tmp/deepbot-ws";
  const mainTs = `${cwd}/src/main.ts`;
  const demoHtml = `${cwd}/demo.html`;
  const archiveBin = `${cwd}/archive.bin`;
  const missingTxt = `${cwd}/missing.txt`;
  const deniedPdf = `${cwd}/denied.pdf`;
  const symlinkDir = `${cwd}/symlink-dir`;

  const app = await open("./fixtures/herdr-dock-open-default.tsx", {
    ...desktop,
    host: {
      params: {
        cwd,
        probeResults: {
          [mainTs]: { accessible: true, resolvedPath: mainTs, entryType: "file" },
          [demoHtml]: { accessible: true, resolvedPath: demoHtml, entryType: "file" },
          [archiveBin]: { accessible: true, resolvedPath: archiveBin, entryType: "file" },
          [missingTxt]: { accessible: false, errorCode: "not_found", message: "本机找不到该文件" },
          [deniedPdf]: { accessible: false, errorCode: "permission_denied", message: "没有权限访问该文件" },
          [symlinkDir]: { accessible: true, resolvedPath: "/tmp/some-dir", entryType: "directory" },
        },
      },
    },
  });

  await app.waitFor("id:herdr-file-row-src");
  await app.press("id:herdr-files-expand");
  await app.waitFor("id:herdr-file-row-src/main.ts");

  // 1. Local accessible files (any extension: .ts, .html, .bin) show 使用默认应用打开 and trigger OS opener.
  await app.rightClick("id:herdr-file-row-src/main.ts");
  const fileMenu = app.menu()?.map(i => i.label) ?? [];
  expect(fileMenu).toContain(OPEN_WITH_DEFAULT_APP_LABEL);
  expect(fileMenu.indexOf(OPEN_WITH_DEFAULT_APP_LABEL)).toBe(fileMenu.indexOf("在文件管理器中打开") - 1);
  await app.chooseMenuItem(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.waitUntil(() => (JSON.parse(app.storage().workspaceDefaultAppOpens ?? "[]") as string[]).length === 1);
  expect(JSON.parse(app.storage().workspaceDefaultAppOpens ?? "[]")).toEqual([mainTs]);

  await app.rightClick("id:herdr-file-row-archive.bin");
  expect(app.menu()?.map(i => i.label)).toContain(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.chooseMenuItem(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.waitUntil(() => (JSON.parse(app.storage().workspaceDefaultAppOpens ?? "[]") as string[]).length === 2);
  expect(JSON.parse(app.storage().workspaceDefaultAppOpens ?? "[]")).toEqual([mainTs, archiveBin]);

  // 2. Directory, root menu, symlink-to-directory, missing, and permission-denied entries hide the action.
  await app.rightClick("id:herdr-file-row-src");
  expect(app.menu()?.map(i => i.label)).not.toContain(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.closeMenu();

  await app.press("id:herdr-files-root-menu");
  expect(app.menu()?.map(i => i.label)).not.toContain(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.closeMenu();

  await app.rightClick("id:herdr-file-row-symlink-dir");
  expect(app.menu()?.map(i => i.label)).not.toContain(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.closeMenu();

  await app.rightClick("id:herdr-file-row-missing.txt");
  expect(app.menu()?.map(i => i.label)).not.toContain(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.closeMenu();

  await app.rightClick("id:herdr-file-row-denied.pdf");
  expect(app.menu()?.map(i => i.label)).not.toContain(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.closeMenu();

  // 3. Filtered flat file list also shows 使用默认应用打开 and opens the matched file.
  await app.type("id:herdr-files-filter", "demo.html");
  await app.waitFor("id:herdr-file-row-demo.html");
  await app.rightClick("id:herdr-file-row-demo.html");
  expect(app.menu()?.map(i => i.label)).toContain(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.chooseMenuItem(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.waitUntil(() => (JSON.parse(app.storage().workspaceDefaultAppOpens ?? "[]") as string[]).length === 3);
  expect(JSON.parse(app.storage().workspaceDefaultAppOpens ?? "[]").at(-1)).toBe(demoHtml);
  await app.press("id:herdr-files-clear");

  // 4. If the file vanishes after menu opens, clicking shows clear error toast without silent failure.
  await app.rightClick("id:herdr-file-row-demo.html");
  expect(app.menu()?.map(i => i.label)).toContain(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.host.send("set-probe", {
    path: demoHtml,
    result: { accessible: false, errorCode: "not_found", message: "本机找不到该文件" },
  });
  await app.chooseMenuItem(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.waitFor("text:/本机找不到该文件/");

  // 5. If the system launcher fails, clicking shows clear error toast.
  await app.host.send("set-open", {
    path: archiveBin,
    result: { ok: false, errorCode: "launch_failed", message: "系统未能使用默认应用打开该文件，请检查默认应用设置" },
  });
  await app.rightClick("id:herdr-file-row-archive.bin");
  await app.chooseMenuItem(OPEN_WITH_DEFAULT_APP_LABEL);
  await app.waitFor("text:/系统未能使用默认应用打开该文件/");
});

test("HerdrDockFiles hides default-app context menu on remote Herdr machine workspaces", async () => {
  const cwd = "/srv/remote-project";
  const remoteFile = `${cwd}/remote.ts`;
  const app = await open("./fixtures/herdr-dock-open-default.tsx", {
    ...desktop,
    host: {
      params: {
        remote: true,
        cwd,
        // Even if a same-named path happens to exist locally, remote workspace must never expose or launch it.
        probeResults: {
          [remoteFile]: { accessible: true, resolvedPath: remoteFile, entryType: "file" },
        },
      },
    },
  });

  await app.waitFor("id:herdr-file-row-remote.ts");
  await app.rightClick("id:herdr-file-row-remote.ts");
  expect(app.menu()).toBe(null);
  expect(app.shows("id:herdr-files-root-menu")).toBe(false);
  expect(JSON.parse(app.storage().workspaceDefaultAppOpens ?? "[]")).toEqual([]);
});
