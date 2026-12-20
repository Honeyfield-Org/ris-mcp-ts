/**
 * Tool 7: ris_dokument — Retrieve full text of a legal document.
 */

import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { DocumentService } from '../document-service.js';
import { CHARACTER_LIMIT, truncateResponse, type OutlineEntry } from '../formatting.js';
import { createErrorResponse, createRisErrorResponse, RIS_ERROR_META_KEY } from '../helpers.js';
import { DocumentOutputShape } from '../types.js';
import { VIEWER_WIDGET_META } from '../widgets.js';

/**
 * Characters of outline a response may carry alongside the document excerpt.
 *
 * Measured against the live API: a court decision's outline serialises to 361
 * characters, a consolidated statute's (ElWG, 612 650 characters, 499 headings)
 * to 38 123 — half again the excerpt it would travel with, in every client,
 * including every one that will never draw a navigation rail. Past this budget
 * the viewer earns the outline from the section call it is about to make anyway,
 * which carries it at no extra cost.
 */
const OUTLINE_BUDGET = CHARACTER_LIMIT / 4;

export function registerDokumentTool(server: McpServer, documents: DocumentService): void {
  // registerAppTool only normalises the UI metadata on the descriptor — it
  // mirrors `_meta.ui.resourceUri` onto the legacy flat key — and passes the
  // handler through untouched. The response below is unchanged by it, which
  // dokument-snapshot.e2e.test.ts pins byte for byte.
  registerAppTool(
    server,
    'ris_dokument',
    {
      title: 'Dokument abrufen',
      description: `Retrieve full text of a legal document.

Use this after searching to load the complete text of a specific law or decision.

Note: For long documents, content may be truncated. Use specific searches to narrow down.`,
      inputSchema: z.object({
        dokumentnummer: z
          .string()
          .optional()
          .describe('RIS document number (e.g., "NOR40052761") - from search results'),
        url: z.string().optional().describe('Direct URL to document content'),
        response_format: z
          .enum(['markdown', 'json'])
          .default('markdown')
          .describe('"markdown" (default) or "json"'),
      }),
      // The structured payload carries the document text itself, byte for byte
      // the same string as the text block below. That is what makes declaring it
      // safe: a client that renders `structuredContent` in place of the text
      // block — the v1.3.0 finding — shows the same document rather than a
      // handful of metadata fields. See DocumentOutputShape.
      outputSchema: z.object(DocumentOutputShape),
      annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false },
      _meta: VIEWER_WIDGET_META,
    },
    async (args, ctx) => {
      const { dokumentnummer, url: inputUrl, response_format } = args;

      try {
        const loaded = await documents.load(
          { dokumentnummer, url: inputUrl, responseFormat: response_format },
          ctx.mcpReq.signal,
        );

        if (!loaded.success) {
          return {
            ...createErrorResponse(loaded.error),
            _meta: { [RIS_ERROR_META_KEY]: loaded.kind },
          };
        }

        const { text, outline: extracted, sourceUrl: contentUrl } = loaded.document;
        let outline: OutlineEntry[] | undefined;
        if (
          response_format === 'markdown' &&
          text.length > CHARACTER_LIMIT &&
          JSON.stringify(extracted).length <= OUTLINE_BUDGET
        ) {
          outline = extracted;
        }

        const result = truncateResponse(text);

        // Text only, and deliberately so: a `resource_link` block alongside it
        // costs the viewer its entire data path in claude.ai, which delivers a
        // widget no tool-result event at all for a result that carries one
        // (measured 2026-08-02 — the trefferliste rendered in the same
        // conversation while the viewer sat on its degradation notice). The URL
        // that block carried is still in the text's `**Quelle:**` link and in
        // `structuredContent.source_url`, so nothing is lost by dropping it.
        // Reversible once the host stops swallowing the event; see DECISIONS.md.
        return {
          content: [{ type: 'text' as const, text: result }],
          // `text` is `result`, not a second rendering of it: the text block and
          // the structured payload are the same string, which is the whole
          // safety argument for declaring an outputSchema here at all. The
          // identifiers let the viewer address the document for further sections
          // on a host that delivers neither the content blocks nor the tool
          // input to a widget.
          structuredContent: {
            ...(dokumentnummer === undefined ? {} : { dokumentnummer }),
            // Echo the resolution path only when the two identifiers coexist.
            // A resolved source_url alone does not mean the caller supplied it.
            ...(dokumentnummer && inputUrl ? { via_url: true } : {}),
            text: result,
            total_length: text.length,
            ...(outline === undefined ? {} : { outline }),
            source_url: contentUrl,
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
