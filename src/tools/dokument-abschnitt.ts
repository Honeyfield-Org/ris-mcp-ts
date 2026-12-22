/**
 * Tool 13: ris_dokument_abschnitt — one section of an open document.
 *
 * The document viewer renders a document that can run to a quarter of a million
 * characters, far past what a single tool response may carry. This tool serves
 * the rest of it section by section, addressed by character offset into the very
 * text `ris_dokument` produced.
 */

import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { DocumentService } from '../document-service.js';
import { chunkResponse } from '../formatting.js';
import { createErrorResponse, createRisErrorResponse, RIS_ERROR_META_KEY } from '../helpers.js';
import { DocumentChunkOutputShape } from '../types.js';
import { DOCUMENT_CHUNK_META } from '../widgets.js';

export function registerDokumentAbschnittTool(server: McpServer, documents: DocumentService): void {
  server.registerTool(
    'ris_dokument_abschnitt',
    {
      title: 'Dokumentabschnitt',
      description:
        'Return one section of a document already open in the RIS document viewer. ' +
        'Intended for the viewer widget, not for direct use — for the full text of a ' +
        'document use `ris_dokument`.',
      inputSchema: z.object({
        dokumentnummer: z
          .string()
          .optional()
          .describe(
            'RIS document number of the open document - from the ris_dokument call that opened it',
          ),
        url: z
          .string()
          .optional()
          .describe(
            'Direct URL of the open document, for documents opened by URL rather than by number',
          ),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe(
            'Character offset into the document text; 0 returns the first section and the outline',
          ),
      }),
      outputSchema: z.object(DocumentChunkOutputShape),
      annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false },
      _meta: DOCUMENT_CHUNK_META,
    },
    async (args, ctx) => {
      const { dokumentnummer, url: inputUrl, offset } = args;

      try {
        const loaded = await documents.load(
          { dokumentnummer, url: inputUrl, responseFormat: 'markdown' },
          ctx.mcpReq.signal,
          'section',
        );
        if (!loaded.success)
          return {
            ...createErrorResponse(loaded.error),
            _meta: { [RIS_ERROR_META_KEY]: loaded.kind },
          };
        const cached = loaded.document;
        const chunk = chunkResponse(cached.text, offset);

        return {
          content: [{ type: 'text' as const, text: chunk.text }],
          structuredContent: {
            ...(dokumentnummer === undefined ? {} : { dokumentnummer }),
            text: chunk.text,
            total_length: chunk.total_length,
            next_offset: chunk.next_offset,
            // The outline describes the whole document, so it rides along with
            // the section that opens it rather than with every one of them.
            ...(offset === 0 ? { outline: cached.outline } : {}),
            source_url: cached.sourceUrl,
          },
        };
      } catch (e) {
        // A cancelled call has no reader left for a German error message; let the
        // abort propagate so the SDK drops the request.
        if (ctx.mcpReq.signal.aborted) {
          throw e;
        }
        return createRisErrorResponse(e);
      }
    },
  );
}
