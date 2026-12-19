import { McpServer } from '@modelcontextprotocol/server';

import { registerRisTools } from './library.js';
import { VERSION } from './version.js';

export function createServer(register: (server: McpServer) => void = registerRisTools): McpServer {
  // The tool and resource lists are fixed at registration and never change, so
  // the server says so. McpServer would otherwise advertise `listChanged: true`,
  // and on 2026-07-28 every `subscriptions/listen` would then hold an SSE stream
  // open for a notification that cannot come. With the bits false the SDK's
  // listen router honours nothing, acknowledges and completes the request at
  // once. `resources.subscribe` and prompts are not declared at all.
  const server = new McpServer(
    { name: 'ris-mcp', version: VERSION },
    { capabilities: { tools: { listChanged: false }, resources: { listChanged: false } } },
  );
  register(server);
  return server;
}
