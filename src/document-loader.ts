/**
 * Shared load path for a single RIS document.
 *
 * `ris_dokument` and `ris_dokument_abschnitt` both need the full text of a
 * document, and they need the *same* text: the chunk tool hands out character
 * offsets into it, and the two resolution strategies below produce different
 * metadata headers, so a document loaded one way is several thousand characters
 * offset against the same document loaded the other way. Sharing the path is
 * what keeps a chunk pointing at what the reader was shown.
 *
 * Everything here — the validation, both SSRF checks, the direct/search
 * strategy and the German error prose — was lifted out of `tools/dokument.ts`
 * unchanged; the strings are part of that tool's response contract.
 */

import {
  ALLOWED_DOCUMENT_HOSTNAMES,
  getDocumentByNumber,
  fetchDocument,
  type DocumentResponse,
  getDocumentRoute,
  isAllowedUrl,
  searchBezirke,
  searchBundesrecht,
  searchJudikatur,
  searchLandesrecht,
  searchSonstige,
} from './client.js';
import type { CachedDocument } from './document-cache.js';
import { readDocumentHtml } from './document-html.js';
import { formatDocumentText, locateHeadings, type DocumentMetadata } from './formatting.js';
import type { CachePolicy } from './http-cache.js';
import { findDocumentByDokumentnummer } from './parser.js';
import type { NormalizedSearchResults } from './types.js';

export type LoadDocumentResult =
  | { success: true; document: CachedDocument; policy?: CachePolicy }
  | { success: false; error: string; kind: 'validation' | 'client' | 'upstream' | 'timeout' };

export interface PreviousDocument {
  document: CachedDocument;
  policy: CachePolicy;
}

export interface LoadDocumentArgs {
  dokumentnummer?: string;
  url?: string;
  responseFormat: 'markdown' | 'json';
}

/**
 * Resolve, fetch and format a document.
 *
 * Returns a German error string for every condition the user can fix. Throws on
 * cancellation and on unexpected upstream failures — callers keep the abort and
 * `formatErrorResponse` handling they already have.
 */
export async function loadDocument(
  args: LoadDocumentArgs,
  signal: AbortSignal,
  previous?: PreviousDocument,
): Promise<LoadDocumentResult> {
  const { dokumentnummer, url: inputUrl, responseFormat } = args;

  if (!dokumentnummer && !inputUrl) {
    return {
      success: false,
      kind: 'validation',
      error:
        '**Fehler:** Bitte gib entweder eine `dokumentnummer` oder eine `url` an.\n\n' +
        'Die Dokumentnummer findest du in den Suchergebnissen von `ris_bundesrecht`, ' +
        '`ris_landesrecht` oder `ris_judikatur`.',
    };
  }

  const allowedDomainsList = ALLOWED_DOCUMENT_HOSTNAMES.join(', ');

  // SSRF protection: validate user-supplied URLs against domain allowlist
  if (inputUrl && !isAllowedUrl(inputUrl)) {
    return {
      success: false,
      kind: 'validation',
      error:
        '**Fehler:** Die angegebene URL ist nicht erlaubt.\n\n' +
        `Nur HTTPS-URLs zu offiziellen RIS-Domains sind zulaessig (${allowedDomainsList}).`,
    };
  }

  let contentUrl = inputUrl;
  let response: DocumentResponse | undefined;
  let metadata: DocumentMetadata;
  /**
   * Whether `metadata.titel` is the URL the caller passed in, for want of any
   * name for the document. Only that placeholder may be replaced by a page
   * title; see the adoption below.
   */
  let titelIsInputUrl = false;

  if (dokumentnummer && !inputUrl) {
    // Strategy: Try direct URL construction first, fallback to search API
    const directResult = await getDocumentByNumber(
      dokumentnummer,
      undefined,
      signal,
      previous?.policy,
    );

    if (directResult.success) {
      // Direct fetch succeeded - use minimal metadata
      response = directResult;
      contentUrl = directResult.url;
      metadata = {
        dokumentnummer,
        applikation: 'Unbekannt',
        titel: dokumentnummer,
        kurztitel: null,
        citation: {},
        dokument_url: directResult.url,
      };
    } else if (directResult.statusCode === 429) {
      // Trying a second endpoint would put more pressure on the same provider.
      return {
        success: false,
        kind: directResult.kind,
        error: '**Fehler:** Das RIS-Abruflimit ist erreicht. Bitte später erneut versuchen.',
      };
    } else {
      // Direct fetch failed - fallback to search API. Routing (endpoint +
      // Applikation) comes from the shared registry in client.ts so it stays
      // consistent with the direct-URL construction. Unknown prefixes default
      // to a Justiz search.
      const route = getDocumentRoute(dokumentnummer);
      const searchParams = {
        Applikation: route?.applikation ?? 'Justiz',
        Dokumentnummer: dokumentnummer,
        DokumenteProSeite: 'Ten',
      };

      let apiResponse: NormalizedSearchResults;
      switch (route?.endpoint) {
        case 'Bundesrecht':
          apiResponse = await searchBundesrecht(searchParams, undefined, signal);
          break;
        case 'Landesrecht':
          apiResponse = await searchLandesrecht(searchParams, undefined, signal);
          break;
        case 'Sonstige':
          apiResponse = await searchSonstige(searchParams, undefined, signal);
          break;
        case 'Bezirke':
          apiResponse = await searchBezirke(searchParams, undefined, signal);
          break;
        case 'Judikatur':
        default:
          apiResponse = await searchJudikatur(searchParams, undefined, signal);
          break;
      }

      // Find the document with matching dokumentnummer (don't blindly take first result)
      const findResult = findDocumentByDokumentnummer(apiResponse.documents, dokumentnummer);

      if (!findResult.success) {
        // Both direct fetch and search failed - provide helpful error
        const directError = directResult.error;
        if (findResult.error === 'no_documents') {
          return {
            success: false,
            kind: directResult.kind,
            error:
              `**Fehler:** Kein Dokument mit der Nummer \`${dokumentnummer}\` gefunden.\n\n` +
              `Direkter Abruf: ${directError}\n` +
              `Suche: Keine Ergebnisse.\n\n` +
              'Bitte pruefe die Dokumentnummer oder verwende eine Suche, ' +
              'um das gewuenschte Dokument zu finden.',
          };
        } else {
          return {
            success: false,
            kind: directResult.kind,
            error:
              `**Fehler:** Dokument \`${dokumentnummer}\` nicht gefunden.\n\n` +
              `Direkter Abruf: ${directError}\n` +
              `Suche: ${findResult.totalResults} Ergebnisse, aber keines mit dieser Dokumentnummer.\n\n` +
              `Bitte verwende eine alternative Suche oder die direkte URL.`,
          };
        }
      }

      const doc = findResult.document;
      contentUrl = doc.content_urls.html ?? undefined;

      if (!contentUrl) {
        return {
          success: false,
          kind: 'client',
          error:
            `**Fehler:** Keine Inhalts-URL fuer Dokument \`${dokumentnummer}\` verfuegbar.\n\n` +
            'Das Dokument hat moeglicherweise keinen abrufbaren Volltext.',
        };
      }

      // SSRF protection: this URL comes straight from the search API response
      // and would otherwise be fetched unchecked. Validate it against the same
      // domain allowlist used for user-supplied URLs.
      if (!isAllowedUrl(contentUrl)) {
        return {
          success: false,
          kind: 'upstream',
          error:
            '**Fehler:** Die Inhalts-URL des Dokuments ist nicht erlaubt.\n\n' +
            `Nur HTTPS-URLs zu offiziellen RIS-Domains sind zulaessig (${allowedDomainsList}).`,
        };
      }

      // Build metadata from search result
      metadata = {
        dokumentnummer: doc.dokumentnummer,
        applikation: doc.applikation,
        titel: doc.titel,
        kurztitel: doc.kurztitel,
        citation: {
          kurztitel: doc.citation.kurztitel,
          langtitel: doc.citation.langtitel,
          kundmachungsorgan: doc.citation.kundmachungsorgan,
          paragraph: doc.citation.paragraph,
          eli: doc.citation.eli,
          inkrafttreten: doc.citation.inkrafttreten,
          ausserkrafttreten: doc.citation.ausserkrafttreten,
        },
        dokument_url: doc.dokument_url,
        gesamte_rechtsvorschrift_url: doc.gesamte_rechtsvorschrift_url,
      };
    }
  } else {
    // Only URL provided - minimal metadata
    metadata = {
      dokumentnummer: dokumentnummer ?? 'Unbekannt',
      applikation: 'Unbekannt',
      titel: inputUrl ?? '',
      kurztitel: null,
      citation: {},
      dokument_url: inputUrl,
    };
    titelIsInputUrl = true;
  }

  if (!contentUrl) {
    return {
      success: false,
      kind: 'validation',
      error: '**Fehler:** Keine gueltige URL zum Abrufen des Dokuments.',
    };
  }

  // Metadata from a fallback search belongs to that search response. A validator
  // on the HTML alone cannot establish its freshness or the direct URL's status.
  const fallback = !response && !inputUrl;
  response ??= await fetchDocument(
    contentUrl,
    undefined,
    signal,
    fallback ? undefined : previous?.policy,
  );
  const policy = fallback ? { freshUntil: 0, noStore: response.policy.noStore } : response.policy;
  if (response.html === null) {
    if (!previous) throw new Error('Unexpected 304 without a cached rendering');
    return { success: true, document: previous.document, policy };
  }

  const parsed = readDocumentHtml(response.html);
  if (titelIsInputUrl && parsed.pageTitle !== null) metadata.titel = parsed.pageTitle;
  const text = formatDocumentText(parsed.text, metadata, responseFormat);
  const outline = responseFormat === 'markdown' ? locateHeadings(parsed.headings, text) : [];
  return { success: true, document: { text, outline, sourceUrl: contentUrl }, policy };
}
