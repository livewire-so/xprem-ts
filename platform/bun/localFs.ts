// Bun uses the Node filesystem implementation through its Node
// compatibility surface, like platform/bun/redisSocket.ts. Its
// conformance must be exercised under Bun in stage 6.
export {
  NodeLocalFileSystem,
  nodeDashboardAssets,
  nodeLocalFileSystem,
  nodeMigrationFs,
  nodeReadFile,
  nodeReadFileOrNull,
} from "../node/localFs.ts";
