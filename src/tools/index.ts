/**
 * Tool registration barrel file.
 *
 * Imports all 14 tool registration functions and provides a single
 * entry point to register them all on the MCP server.
 */

import type { McpServer } from '@modelcontextprotocol/server';

import type { DocumentService } from '../document-service.js';
import { registerWidgetResources } from '../widgets.js';

import { registerBezirkeTool } from './bezirke.js';
import { registerBundesgesetzblattTool } from './bundesgesetzblatt.js';
import { registerBundesrechtTool } from './bundesrecht.js';
import { registerDokumentAbschnittTool } from './dokument-abschnitt.js';
import { registerDokumentTool } from './dokument.js';
import { registerDokumenteTool } from './dokumente.js';
import { registerGemeindenTool } from './gemeinden.js';
import { registerHistoryTool } from './history.js';
import { registerJudikaturTool } from './judikatur.js';
import { registerLandesgesetzblattTool } from './landesgesetzblatt.js';
import { registerLandesrechtTool } from './landesrecht.js';
import { registerRegierungsvorlagenTool } from './regierungsvorlagen.js';
import { registerSonstigeTool } from './sonstige.js';
import { registerVerordnungenTool } from './verordnungen.js';

// The caller supplies the document service so per-request servers can share
// the viewer snapshots, pending reads and four download slots of one host.
export function registerToolsOn(server: McpServer, documents: DocumentService): void {
  registerWidgetResources(server);

  registerBundesrechtTool(server);
  registerLandesrechtTool(server);
  registerJudikaturTool(server);
  registerBundesgesetzblattTool(server);
  registerLandesgesetzblattTool(server);
  registerRegierungsvorlagenTool(server);
  registerDokumentTool(server, documents);
  registerDokumentAbschnittTool(server, documents);
  registerDokumenteTool(server, documents);
  registerBezirkeTool(server);
  registerGemeindenTool(server);
  registerSonstigeTool(server);
  registerHistoryTool(server);
  registerVerordnungenTool(server);
}
