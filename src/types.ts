/**
 * Zod schemas and TypeScript types for the RIS MCP Server.
 *
 * This module defines all data models used for interacting with the Austrian
 * Legal Information System (RIS) API, including enums for various search
 * parameters and document models for representing legal documents.
 */

import { z } from 'zod';

import {
  JUDIKATUR_DOKUMENTTYPEN,
  JUDIKATUR_GERICHTSBARKEITEN,
  JUDIKATUR_RECHTSGEBIETE,
} from './facets.js';

// =============================================================================
// Enums
// =============================================================================

/**
 * Application types for federal law searches in RIS.
 */
export const BundesrechtApplikationSchema = z.enum([
  'BrKons', // Consolidated federal law
  'Begut', // Draft legislation
  'BgblAuth', // Federal Law Gazette authentic
  'Erv', // English translations
]);
export type BundesrechtApplikation = z.infer<typeof BundesrechtApplikationSchema>;

/**
 * Court/jurisdiction types for case law searches in RIS — see
 * {@link JUDIKATUR_GERICHTSBARKEITEN} for the values and what they select.
 */
export const JudikaturGerichtSchema = z.enum(JUDIKATUR_GERICHTSBARKEITEN);
export type JudikaturGericht = z.infer<typeof JudikaturGerichtSchema>;

/**
 * Document type filter for Judikatur searches — see
 * {@link JUDIKATUR_DOKUMENTTYPEN} for what each value searches.
 */
export const JudikaturDokumenttypSchema = z.enum(JUDIKATUR_DOKUMENTTYPEN);
export type JudikaturDokumenttyp = z.infer<typeof JudikaturDokumenttypSchema>;

/**
 * Broad legal area filter (Justiz only) — see {@link JUDIKATUR_RECHTSGEBIETE}.
 */
export const JudikaturRechtsgebietSchema = z.enum(JUDIKATUR_RECHTSGEBIETE);
export type JudikaturRechtsgebiet = z.infer<typeof JudikaturRechtsgebietSchema>;

/**
 * Sort order for Judikatur searches (by decision date).
 */
export const JudikaturSortierungSchema = z.enum(['datum_auf', 'datum_ab']);
export type JudikaturSortierung = z.infer<typeof JudikaturSortierungSchema>;

/**
 * Section type for Bundesrecht/Landesrecht Abschnitt (Von/Bis) filters.
 * Article-based laws (e.g. B-VG) require "Artikel"; most laws use "Paragraph".
 */
export const AbschnittTypSchema = z.enum(['Paragraph', 'Artikel', 'Anlage']);
export type AbschnittTyp = z.infer<typeof AbschnittTypSchema>;

/**
 * Austrian federal states (Bundesländer).
 * Note: Uses Umlauts (ö, ä) for display purposes.
 */
export const BundeslandSchema = z.enum([
  'Wien',
  'Niederösterreich',
  'Oberösterreich',
  'Steiermark',
  'Tirol',
  'Kärnten',
  'Salzburg',
  'Vorarlberg',
  'Burgenland',
]);
export type Bundesland = z.infer<typeof BundeslandSchema>;

/**
 * Austrian federal states for Landesrecht API (ASCII versions without Umlauts).
 * The RIS API uses the SucheIn format (e.g., Bundesland.SucheInWien=true).
 */
export const LANDESRECHT_BUNDESLAENDER = [
  'Wien',
  'Niederoesterreich',
  'Oberoesterreich',
  'Salzburg',
  'Tirol',
  'Vorarlberg',
  'Kaernten',
  'Steiermark',
  'Burgenland',
] as const;

export const LandesrechtBundeslandSchema = z.enum(LANDESRECHT_BUNDESLAENDER);
export type LandesrechtBundesland = z.infer<typeof LandesrechtBundeslandSchema>;

/**
 * Date format validation schema (YYYY-MM-DD).
 * Used for date parameters in RIS API requests.
 */
export const DateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, {
  message: 'Datum muss im Format YYYY-MM-DD sein (z.B. 2024-01-15)',
});

export const OptionalDateSchema = DateSchema.optional();

/**
 * Number of documents per page for paginated API responses.
 */
export const DokumenteProSeiteSchema = z.enum([
  'Ten', // 10 documents
  'Twenty', // 20 documents
  'Fifty', // 50 documents
  'OneHundred', // 100 documents
]);
export type DokumenteProSeite = z.infer<typeof DokumenteProSeiteSchema>;

/**
 * Allowed page sizes for tool `limit` parameters.
 *
 * Only 10/20/50/100 map cleanly to the RIS API's DokumenteProSeite enum;
 * any other value would be silently coerced to 20, so the schema rejects it
 * up front instead.
 *
 * The description is the model's only cost signal: `limit` is chosen by the
 * model, not the user, and without it a broad search reached for 100 and lost
 * the whole answer to the client's result limit (#106). It lives here rather
 * than on the eleven tools so it cannot drift between them.
 */
export const LimitSchema = z
  .union([z.literal(10), z.literal(20), z.literal(50), z.literal(100)])
  .default(20)
  .describe(
    'Results per page: 10, 20, 50 or 100 (default: 20). Every hit costs about 1k characters of structured payload, so prefer 20 for browsing and 50 for a broad survey; a page that would exceed the payload budget is delivered at the next smaller page size and says so (page_size, query.limit and notice).',
  );
export type Limit = z.infer<typeof LimitSchema>;

/**
 * Page number for tool `seite` parameters (1-based integer).
 */
export const SeiteSchema = z.number().int().min(1).default(1);

/**
 * Output format for MCP tool responses.
 */
export const ResponseFormatSchema = z.enum(['markdown', 'json']);
export type ResponseFormat = z.infer<typeof ResponseFormatSchema>;

// =============================================================================
// Document Models
// =============================================================================

/**
 * URLs for accessing document content in different formats.
 */
export const ContentUrlSchema = z.object({
  xml: z.string().nullable().optional(),
  html: z.string().nullable().optional(),
  rtf: z.string().nullable().optional(),
  pdf: z.string().nullable().optional(),
});
export type ContentUrl = z.infer<typeof ContentUrlSchema>;

/**
 * Citation information for a legal document.
 */
export const CitationSchema = z.object({
  kurztitel: z.string().nullable().optional(),
  langtitel: z.string().nullable().optional(),
  kundmachungsorgan: z.string().nullable().optional(),
  paragraph: z.string().nullable().optional(),
  eli: z.string().nullable().optional(),
  inkrafttreten: z.string().nullable().optional(),
  ausserkrafttreten: z.string().nullable().optional(),
});
export type Citation = z.infer<typeof CitationSchema>;

/**
 * A single legal document from the RIS database.
 *
 * The four court fields are present on every Judikatur document and absent on
 * laws and gazettes, so their presence identifies a court decision; `null` means
 * RIS supplied no value for that particular decision.
 */
export const DocumentSchema = z.object({
  dokumentnummer: z.string(),
  applikation: z.string(),
  titel: z.string(),
  kurztitel: z.string().nullable().optional(),
  citation: CitationSchema,
  citation_display: z.string().describe('Preformatted citation line as shown in the text output'),
  content_urls: ContentUrlSchema,
  dokument_url: z.string().nullable().optional(),
  gesamte_rechtsvorschrift_url: z.string().nullable().optional(),
  gericht: z
    .string()
    .nullable()
    .optional()
    .describe('Deciding court or authority (Judikatur documents only)'),
  geschaeftszahl: z
    .string()
    .nullable()
    .optional()
    .describe('Case number(s), semicolon-separated when several (Judikatur documents only)'),
  entscheidungsdatum: z
    .string()
    .nullable()
    .optional()
    .describe('Decision date as YYYY-MM-DD (Judikatur documents only)'),
  rechtssatznummer: z
    .string()
    .nullable()
    .optional()
    .describe('Rechtssatz number, e.g. "RS0018547" (Judikatur Rechtssatz documents only)'),
});
export type Document = z.infer<typeof DocumentSchema>;

/**
 * One document as it travels in a search tool's `structuredContent`.
 *
 * A projection of {@link DocumentSchema} without its redundancies: `kurztitel`
 * always equals `titel` (the parser derives both from the same field),
 * `citation.kurztitel` repeats it once more, and the xml/rtf renditions are the
 * html URL with another extension — together 35 % of a Judikatur page. A
 * decision loses nothing: its case number stays in `geschaeftszahl`. The text
 * block keeps the full shape (#106).
 */
export const StructuredDocumentSchema = DocumentSchema.omit({ kurztitel: true }).extend({
  citation: CitationSchema.omit({ kurztitel: true }),
  content_urls: ContentUrlSchema.pick({ html: true, pdf: true }),
});
export type StructuredDocument = z.infer<typeof StructuredDocumentSchema>;

/**
 * Paginated search results from the RIS API.
 */
export const SearchResultSchema = z.object({
  total_hits: z.number().min(0),
  page: z.number().min(1),
  page_size: z.number().min(1).max(100),
  has_more: z.boolean(),
  documents: z.array(DocumentSchema),
});
export type SearchResult = z.infer<typeof SearchResultSchema>;

/** CC BY 4.0 attribution every successful result carries (see attribution.ts). */
export const AttributionSchema = z
  .object({
    text: z.string(),
    license: z.string(),
    source_url: z.string(),
  })
  .describe('Quellenangabe nach CC BY 4.0');

/**
 * Shape declared as `outputSchema` by every search tool, describing the
 * `structuredContent` they return.
 *
 * Mirrors {@link SearchResultSchema} but drops its numeric bounds: the pagination
 * values are taken verbatim from the RIS response, and a value outside the
 * expected range must stay inspectable data rather than become a schema
 * violation that fails the whole tool call.
 */
export const SearchResultOutputShape = {
  attribution: AttributionSchema.optional(),
  total_hits: z.number().describe('Total number of documents in RIS matching the search'),
  page: z.number().describe('Page number of this result set (1-based)'),
  page_size: z.number().describe('Number of documents per page'),
  has_more: z.boolean().describe('Whether further result pages are available'),
  notice: z
    .string()
    .optional()
    .describe(
      'Present when the page was delivered at a smaller size than requested to fit the payload budget — page, page_size and query already describe the delivered page; page with query.limit',
    ),
  documents: z.array(StructuredDocumentSchema).describe('The documents on this page'),
  query: z
    .object({
      tool: z
        .string()
        .describe('Name of the tool that produced this result — call it again to paginate'),
    })
    .catchall(z.unknown())
    .optional()
    .describe(
      'Echo of the validated search parameters alongside the tool name — re-issue the call with an incremented "seite" for the next page',
    ),
};

/** One jump target of the document viewer's outline. */
export const OutlineEntryShape = {
  level: z.number().int().describe('Heading level 1-6 as marked up in the RIS source'),
  label: z.string().describe('Heading text'),
  offset: z.number().int().describe('Character offset of the heading in the document text'),
  span: z
    .number()
    .int()
    .describe(
      'Characters up to the next heading, or to the end of the text — tells a one-line metadata field from a real section',
    ),
};

/**
 * Shape declared as `outputSchema` by `ris_dokument_abschnitt`.
 *
 * Safe for the same reason {@link DocumentOutputShape} is: the text a client
 * would lose by rendering only `structuredContent` is inside `structuredContent`.
 */
export const DocumentChunkOutputShape = {
  attribution: AttributionSchema.optional(),
  /**
   * Absent for a document the caller addressed by URL: it has no Dokumentnummer
   * to echo, and inventing one — the URL, or the "Unbekannt" placeholder the
   * loader uses internally — would hand the viewer a key that does not resolve.
   * `source_url` identifies those documents instead.
   */
  dokumentnummer: z
    .string()
    .optional()
    .describe('RIS document number of the document this section belongs to'),
  text: z.string().describe('The requested section of the document text'),
  total_length: z
    .number()
    .int()
    .describe(
      'Length of the complete document text — compare across calls to detect that the document was re-fetched and offsets shifted',
    ),
  next_offset: z
    .number()
    .int()
    .nullable()
    .describe('Offset to request for the following section, or null at the end of the document'),
  outline: z
    .array(z.object(OutlineEntryShape))
    .optional()
    .describe(
      'Jump targets of the document. Only returned for offset 0; empty when the document has no headings',
    ),
  source_url: z.string().optional().describe('RIS URL the document text was rendered from'),
};

/**
 * Shape declared as `outputSchema` by `ris_dokument`.
 *
 * The v1.3.0 live finding — clients that render `structuredContent` in place of
 * the text block, so the document disappeared behind a handful of metadata
 * fields — is answered by construction rather than by omission: `text` is the
 * text block, byte for byte. A client that renders only the structured payload
 * shows the same document. Omitting the schema instead is what left the viewer
 * blind in claude.ai, whose only proven channel to a widget is
 * `structuredContent` (Live-Befund 2026-08-02).
 *
 * Deliberately *not* here: `next_offset`. `text` is the truncated rendering with
 * a German notice appended, not a chunk, so its length is not an offset into the
 * document — `ris_dokument_abschnitt` starts the canonical series at 0.
 */
export const DocumentOutputShape = {
  via_url: z
    .boolean()
    .optional()
    .describe('Both number and URL were supplied. Use both when paging.'),
  attribution: AttributionSchema.optional(),
  /** Absent for a URL-addressed document, exactly as in the chunk shape above. */
  dokumentnummer: z
    .string()
    .optional()
    .describe('RIS document number of this document, echoed from the request'),
  text: z
    .string()
    .describe(
      'The document text, identical to the text content block — truncated at 25000 characters with a German notice when the document is longer',
    ),
  total_length: z
    .number()
    .int()
    .describe(
      'Length of the string "text" was cut from — the full rendered document in the requested format; greater than the length of "text" when the document was truncated',
    ),
  outline: z
    .array(z.object(OutlineEntryShape))
    .optional()
    .describe(
      'Jump targets of the document. Returned for a truncated markdown response whose outline is small enough to travel with it — a document that fits in one response has nothing to navigate to, and a statute-sized outline is fetched with the next section instead',
    ),
  source_url: z.string().optional().describe('RIS URL the document text was rendered from'),
};

// =============================================================================
// Raw API Response Types
// =============================================================================

/**
 * Raw content URL from API response.
 */
export interface RawContentUrl {
  DataType?: string;
  Url?: string;
}

/**
 * Raw URLs container from API response.
 */
export interface RawUrls {
  ContentUrl?: RawContentUrl | RawContentUrl[];
}

/**
 * Raw content reference from API response.
 */
export interface RawContentReference {
  ContentType?: string;
  Name?: string | { '#text'?: string };
  Urls?: RawUrls;
}

/**
 * Raw hits info from API response.
 */
export interface RawHitsInfo {
  '#text'?: string | number;
  '@pageNumber'?: string | number;
  '@pageSize'?: string | number;
}

/**
 * Court-specific head-note block nested under the applikation name inside
 * Judikatur metadata (e.g. Judikatur.Vfgh, Judikatur.Dsk).
 *
 * Which field is populated depends on the court: Vfgh/Vwgh/Justiz/Bvwg expose
 * "Leitsatz", while Dsk/Pvak/Dok use "Kurzinformation" (verified against RIS
 * API v2.6). Most courts populate at most one; some (Lvwg, Gbk, Bks, ...) expose
 * neither.
 */
export interface RawJudikaturCourtBlock {
  Leitsatz?: string;
  Kurzinformation?: string;
  /**
   * Rechtssatz identifier. RIS spells it two ways: Justiz and Pvak nest a list
   * under `Rechtssatznummern.item`, Vwgh exposes a bare `Rechtssatznummer`.
   * Courts that publish no Rechtssätze (Vfgh, Bvwg, Lvwg, Dsk, Gbk, Dok) have
   * neither. Verified against the live API v2.6 on 2026-08-01.
   */
  Rechtssatznummern?: { item?: string | string[] };
  Rechtssatznummer?: string;
}

/**
 * Judikatur (case-law) metadata from the API response.
 *
 * The head-note lives in a nested block keyed by the RIS applikation name, so
 * every supported court is declared here. This lets the parser read the block
 * via a typed lookup instead of an untyped `Record<string, unknown>` index.
 */
export interface RawJudikaturMetadata {
  Geschaeftszahl?: { item?: string | string[] } | string;
  Entscheidungsdatum?: string;
  Justiz?: RawJudikaturCourtBlock;
  Vfgh?: RawJudikaturCourtBlock;
  Vwgh?: RawJudikaturCourtBlock;
  Bvwg?: RawJudikaturCourtBlock;
  Lvwg?: RawJudikaturCourtBlock;
  Dsk?: RawJudikaturCourtBlock;
  Gbk?: RawJudikaturCourtBlock;
  Pvak?: RawJudikaturCourtBlock;
  Dok?: RawJudikaturCourtBlock;
  AsylGH?: RawJudikaturCourtBlock;
  Normenliste?: RawJudikaturCourtBlock;
  Verg?: RawJudikaturCourtBlock;
  Uvs?: RawJudikaturCourtBlock;
  Ubas?: RawJudikaturCourtBlock;
  Umse?: RawJudikaturCourtBlock;
  Bks?: RawJudikaturCourtBlock;
}

/**
 * Raw document reference from API response.
 */
export interface RawDocumentReference {
  Data?: {
    Metadaten?: {
      Technisch?: {
        ID?: string;
        Applikation?: string;
        /**
         * Issuing body. For Judikatur this is the deciding court or authority
         * and matches the nested `Judikatur.<Applikation>.Gericht` wherever
         * that exists; for Bundesrecht it names the publisher ("BKA
         * (Bundeskanzleramt)"), so it is only a court in the Judikatur branch.
         */
        Organ?: string;
      };
      Allgemein?: {
        DokumentUrl?: string;
      };
      Bundesrecht?: {
        Kurztitel?: string;
        Langtitel?: string;
        Titel?: string;
        Eli?: string;
        BrKons?: {
          Kundmachungsorgan?: string;
          ArtikelParagraphAnlage?: string;
          Inkrafttretensdatum?: string;
          Ausserkrafttretensdatum?: string;
          GesamteRechtsvorschriftUrl?: string;
        };
      };
      Landesrecht?: {
        Kurztitel?: string;
        Langtitel?: string;
        Titel?: string;
        Eli?: string;
        LrKons?: {
          Kundmachungsorgan?: string;
          ArtikelParagraphAnlage?: string;
          Inkrafttretensdatum?: string;
          Ausserkrafttretensdatum?: string;
          GesamteRechtsvorschriftUrl?: string;
        };
      };
      Judikatur?: RawJudikaturMetadata;
    };
    Dokumentliste?: {
      ContentReference?: RawContentReference | RawContentReference[];
    };
  };
}

/**
 * Raw API search response structure.
 */
export interface RawApiResponse {
  OgdSearchResult?: {
    OgdDocumentResults?: {
      Hits?: RawHitsInfo | string | number;
      OgdDocumentReference?: RawDocumentReference | RawDocumentReference[];
    };
  };
}

/**
 * Normalized search results from client.
 */
export interface NormalizedSearchResults {
  hits: number;
  page_number: number;
  page_size: number;
  documents: RawDocumentReference[];
}

// =============================================================================
// Helper for limit mapping
// =============================================================================

/**
 * Map numeric limit to RIS API DokumenteProSeite value.
 */
export function limitToDokumenteProSeite(limit: number): DokumenteProSeite {
  const mapping: Record<number, DokumenteProSeite> = {
    10: 'Ten',
    20: 'Twenty',
    50: 'Fifty',
    100: 'OneHundred',
  };
  return mapping[limit] ?? 'Twenty';
}
