#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { createServer } from './server.js';

// The opening exchange selects the protocol. A discovery probe may be
// discarded before a legacy initialize, so each factory call needs a fresh server.
serveStdio(() => createServer(), {
  onerror: (error) => console.error('RIS MCP stdio:', error),
});
