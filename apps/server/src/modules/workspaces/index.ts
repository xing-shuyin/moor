export { WorkspaceService, type WorkspaceServiceOptions, type ConnectionTestResult } from "./service.js";
export { registerWorkspaceRoutes } from "./routes.js";
export { PathBoundaryError, createLocalPathGuard, resolveLocalInside, resolveRemoteInside, toRelativePosix, shellQuote } from "./paths.js";
export type { ProjectFs, SshConnectionRecord, WorkspaceRecord, WorkspaceSecrets } from "./types.js";
export type { SshConnection } from "./ssh-client.js";
export { toPublicConnection, toPublicWorkspace } from "./types.js";
