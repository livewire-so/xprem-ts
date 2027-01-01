// Node entry wiring for the shared Node-API filesystem
// implementation (platform/node-compat/localFs.ts). The
// implementation is shared with Bun through its Node
// compatibility surface; neither runtime imports the other's
// directory (PORTING.md section 12).
export {
  NodeLocalFileSystem,
  nodeDashboardAssets,
  nodeLocalFileSystem,
  nodeMigrationFs,
  nodeReadFile,
  nodeReadFileOrNull,
} from "../node-compat/localFs.ts";
