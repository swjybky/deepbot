import type { MiniExpressApp } from "./shims/express.ts";
import { registerWorkspaceFileRoutes, type WorkspaceRoots } from "./workspace-files.ts";
import { registerWorkspaceGitRoutes } from "./workspace-git.ts";
import { registerWorkspacePreview } from "./workspace-preview.ts";

export function registerWorkspaceDockRoutes(app: MiniExpressApp, roots: WorkspaceRoots): void {
  registerWorkspaceGitRoutes(app, roots);
  registerWorkspaceFileRoutes(app, roots);
  registerWorkspacePreview(app, roots);
}
