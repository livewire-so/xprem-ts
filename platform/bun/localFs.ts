// Bun entry wiring for the shared Node-API filesystem
// implementation (platform/node-compat/localFs.ts), used
// through Bun's Node compatibility surface. Its conformance
// must be exercised under Bun (stage-6 gate); Bun code never
// imports platform/node/ directly (PORTING.md section 12).
export {
  NodeLocalFileSystem,
  nodeDashboardAssets,
  nodeLocalFileSystem,
  nodeMigrationFs,
  nodeReadFile,
  nodeReadFileOrNull,
} from "../node-compat/localFs.ts";
