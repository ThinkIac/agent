// Compatibility boundary for integrations that imported the former Agent-owned
// MCP module. Configuration and protocol handling now belong to packages/mcp.
export {
  discoverMcpTools,
  listMcpProviders,
  removeMcpProvider,
  refreshMcpProvider,
  saveMcpProvider,
} from '../mcp/providers.js'
