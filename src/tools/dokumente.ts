import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { ATTRIBUTION, ATTRIBUTION_BLOCK } from '../attribution.js';
import type { DocumentService } from '../document-service.js';
import { CHARACTER_LIMIT } from '../formatting.js';
import { formatErrorResponse, RIS_ERROR_META_KEY, risErrorKind } from '../helpers.js';
import { AttributionSchema } from '../types.js';

const itemSchema = z.discriminatedUnion('success', [
  z.object({
    dokumentnummer: z.string(),
    success: z.literal(true),
    text: z.string(),
    total_length: z.number().int(),
    truncated: z.boolean(),
    source_url: z.string().optional(),
  }),
  z.object({
    dokumentnummer: z.string(),
    success: z.literal(false),
    error: z.string(),
    kind: z.string(),
  }),
]);

type Item = z.infer<typeof itemSchema>;

const notice = '\n\n[Auszug gekürzt – weiter mit ris_dokument.]';
const envelope = Math.max(
  JSON.stringify({ documents: [], attribution: ATTRIBUTION }).length,
  ('\n\n---\n' + ATTRIBUTION_BLOCK).length,
);

function title(id: string): string {
  return '## ' + id + '\n\n';
}

// Charge both channels for their metadata, separators and attribution before
// slicing. The larger overhead leaves room for either representation.
function available(item: Item, budget: number): number {
  return (
    budget -
    Math.max(JSON.stringify(item).length + 1, title(item.dokumentnummer).length + notice.length + 2)
  );
}

function failure(dokumentnummer: string, kind: string, error: string, budget: number): Item {
  const item: Item = { dokumentnummer, success: false, kind, error: '' };
  item.error = excerpt(error, available(item, budget));
  return item;
}

// Keep one slot per input, even on failure. Count JSON escapes as well so
// quote-heavy documents cannot inflate structuredContent beyond the budget.
function excerpt(text: string, budget: number): string {
  if (text.length <= budget && JSON.stringify(text).length <= budget) return text;
  let low = 0;
  let high = Math.min(text.length, budget);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (JSON.stringify(text.slice(0, mid)).length <= budget) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low).replace(/[\uD800-\uDBFF]$/, '');
}

export function registerDokumenteTool(server: McpServer, documents: DocumentService): void {
  server.registerTool(
    'ris_dokumente',
    {
      title: 'Mehrere Dokumente abrufen',
      description:
        'Compare 1–10 RIS documents by number. Returns ordered Markdown excerpts and individual errors within a shared 25,000-character budget. Use ris_dokument for a longer excerpt and the viewer.',
      inputSchema: z.object({
        dokumentnummern: z
          .array(z.string().regex(/^[A-Z][A-Z0-9_]{4,49}$/))
          .min(1)
          .max(10)
          .describe('RIS document numbers in the desired result order'),
      }),
      outputSchema: z.object({
        documents: z.array(itemSchema),
        attribution: AttributionSchema.optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false },
    },
    async ({ dokumentnummern }, ctx) => {
      const budget = Math.floor((CHARACTER_LIMIT - envelope) / dokumentnummern.length);
      async function read(dokumentnummer: string): Promise<Item> {
        try {
          const loaded = await documents.load(
            { dokumentnummer, responseFormat: 'markdown' },
            ctx.mcpReq.signal,
            'batch',
          );
          if (!loaded.success) return failure(dokumentnummer, loaded.kind, loaded.error, budget);
          const { text, sourceUrl } = loaded.document;
          const item: Item = {
            dokumentnummer,
            success: true,
            text: '',
            total_length: text.length,
            truncated: false,
            source_url: sourceUrl,
          };
          // Reserve at least half the slot for the excerpt even for unusually long URLs.
          if (available(item, budget) < budget / 2) delete item.source_url;
          item.text = excerpt(text, available(item, budget));
          item.truncated = item.text.length < text.length;
          return item;
        } catch (error) {
          ctx.mcpReq.signal.throwIfAborted();
          return failure(dokumentnummer, risErrorKind(error), formatErrorResponse(error), budget);
        }
      }

      const unique = new Map<string, Promise<Item>>();
      const items = await Promise.all(
        dokumentnummern.map((id) => {
          const pending = unique.get(id) ?? read(id);
          unique.set(id, pending);
          return pending;
        }),
      );
      const text = items
        .map((item) => {
          const body = item.success ? item.text + (item.truncated ? notice : '') : item.error;
          return title(item.dokumentnummer) + body;
        })
        .join('\n\n');
      const failed = items.every((item) => !item.success);
      return {
        content: [{ type: 'text' as const, text }],
        structuredContent: { documents: items },
        ...(failed ? { isError: true, _meta: { [RIS_ERROR_META_KEY]: items[0].kind } } : {}),
      };
    },
  );
}
