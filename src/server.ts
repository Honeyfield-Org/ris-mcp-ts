import { McpServer } from '@modelcontextprotocol/server';

import { registerRisTools } from './library.js';
import { VERSION } from './version.js';

export function createServer(register: (server: McpServer) => void = registerRisTools): McpServer {
  const server = new McpServer({ name: 'ris-mcp', version: VERSION });
  register(server);
  return server;
}
