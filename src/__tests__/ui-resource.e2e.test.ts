/**
 * E2E tests for the MCP Apps registration: the two widget resources and the UI
 * metadata that points the 11 search tools and `ris_dokument` at them.
 *
 * These assertions pin the wire contract #49 builds on, so they go through a
 * real Client over InMemoryTransport rather than inspecting the registry.
 *
 * On CSP: the ext-apps typings put `csp` on the *resource*, not the tool —
 * `McpUiToolMeta.csp` is declared `never` with the note that hosts read the
 * value from the `resources/read` content item (falling back to the
 * `resources/list` entry) and ignore it on the tool. We therefore declare it in
 * both of those places and assert it is absent from the tools.
 */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { createServer } from '../server.js';

// =============================================================================
// Setup: MCP Client connected to server via InMemoryTransport
// =============================================================================

const server = createServer();
let client: Client;
let clientTransport: InMemoryTransport;
let serverTransport: InMemoryTransport;

beforeAll(async () => {
  [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  client = new Client({ name: 'test-client', version: '1.0.0' });

  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterAll(async () => {
  await client.close();
  await server.close();
});

const WIDGET_URI = 'ui://ris-mcp/trefferliste';
const VIEWER_URI = 'ui://ris-mcp/viewer';

/** Both resources declare the identical policy, so both are checked for it. */
const WIDGET_URIS: [string, string][] = [
  ['Trefferliste', WIDGET_URI],
  ['Dokument-Viewer', VIEWER_URI],
];

/** The 11 search tools that render the Trefferliste widget. */
const SEARCH_TOOLS = [
  'ris_bundesrecht',
  'ris_landesrecht',
  'ris_judikatur',
  'ris_bundesgesetzblatt',
  'ris_landesgesetzblatt',
  'ris_regierungsvorlagen',
  'ris_bezirke',
  'ris_gemeinden',
  'ris_sonstige',
  'ris_history',
  'ris_verordnungen',
];

/** The CSP every host should apply: the widget is fully self-contained. */
const EXPECTED_CSP = {
  connectDomains: [],
  resourceDomains: [],
  frameDomains: [],
  baseUriDomains: [],
};

/**
 * The same policy under ChatGPT's legacy key, which is the one it reads.
 *
 * snake_case, and without the two fields that would have no meaning here:
 * `base_uri_domains` is not part of that key, and `redirect_domains` governs
 * `openExternal` targets rather than mirroring anything in `_meta.ui.csp`.
 */
const EXPECTED_CSP_CHATGPT = {
  connect_domains: [],
  resource_domains: [],
  frame_domains: [],
};

/** `_meta.ui` as it arrives over the wire, before narrowing. */
interface WireUiMeta {
  resourceUri?: string;
  availableDisplayModes?: string[];
  csp?: unknown;
  domain?: unknown;
}

interface WireMetaCarrier {
  _meta?: Record<string, unknown>;
}

function uiMeta(carrier: WireMetaCarrier | undefined): WireUiMeta | undefined {
  return carrier?._meta?.ui as WireUiMeta | undefined;
}

// =============================================================================
// 1. Widget Resource
// =============================================================================

describe.each(WIDGET_URIS)('widget resource: %s', (_name, uri) => {
  it('advertises fullscreen only for the viewer, on both list and read', async () => {
    const { resources } = await client.listResources();
    const { contents } = await client.readResource({ uri });
    const expected = uri === VIEWER_URI ? ['inline', 'fullscreen'] : undefined;
    expect(uiMeta(resources.find((r) => r.uri === uri))?.availableDisplayModes).toEqual(expected);
    expect(uiMeta(contents[0] as WireMetaCarrier)?.availableDisplayModes).toEqual(expected);
  });

  it('should list the widget', async () => {
    const { resources } = await client.listResources();

    const widget = resources.find((resource) => resource.uri === uri);
    expect(widget).toBeDefined();
  });

  it('should advertise the MCP Apps MIME type on the listing entry', async () => {
    // Hosts decide from `resources/list` alone whether an entry is a renderable
    // app, so the listing MIME type has to match the one `resources/read`
    // returns — `registerAppResource` defaults it, which is worth pinning.
    const { resources } = await client.listResources();
    const widget = resources.find((resource) => resource.uri === uri);

    expect(widget?.mimeType).toBe(RESOURCE_MIME_TYPE);
  });

  it('should serve the generated single-file document under the MCP Apps MIME type', async () => {
    const content = await client.readResource({ uri });

    expect(content.contents[0].mimeType).toBe(RESOURCE_MIME_TYPE);
    // Inlining itself is guarded by ui-template.test.ts — this only proves the
    // generated template is what gets served.
    expect((content.contents[0] as { text: string }).text).toContain('nojs-marker');
  });

  it('should declare an explicit CSP on the resource content item', async () => {
    const content = await client.readResource({ uri });

    expect(uiMeta(content.contents[0] as WireMetaCarrier)?.csp).toEqual(EXPECTED_CSP);
  });

  it('should declare the same CSP on the listing entry hosts fall back to', async () => {
    const { resources } = await client.listResources();
    const widget = resources.find((resource) => resource.uri === uri);

    expect(uiMeta(widget)?.csp).toEqual(EXPECTED_CSP);
  });

  it('should repeat the CSP under the key ChatGPT reads, in both places', async () => {
    const { resources } = await client.listResources();
    const widget = resources.find((resource) => resource.uri === uri);
    const content = await client.readResource({ uri });

    expect(widget?._meta?.['openai/widgetCSP']).toEqual(EXPECTED_CSP_CHATGPT);
    expect((content.contents[0] as WireMetaCarrier)._meta?.['openai/widgetCSP']).toEqual(
      EXPECTED_CSP_CHATGPT,
    );
  });

  it('should allowlist nothing in either spelling of the CSP', async () => {
    // The two objects are written out separately, so this is what keeps them
    // from drifting apart into two different policies.
    const content = await client.readResource({ uri });
    const meta = (content.contents[0] as WireMetaCarrier)._meta;

    const domains = [
      ...Object.values(
        uiMeta(content.contents[0] as WireMetaCarrier)?.csp as Record<string, string[]>,
      ),
      ...Object.values(meta?.['openai/widgetCSP'] as Record<string, string[]>),
    ];

    expect(domains.length).toBeGreaterThan(0);
    for (const list of domains) {
      expect(list).toEqual([]);
    }
  });

  it('should set no domain on the resource', async () => {
    const { resources } = await client.listResources();
    const widget = resources.find((resource) => resource.uri === uri);
    const content = await client.readResource({ uri });

    expect(uiMeta(widget)).not.toHaveProperty('domain');
    expect(uiMeta(content.contents[0] as WireMetaCarrier)).not.toHaveProperty('domain');
  });
});

describe('the two widget resources', () => {
  it('should serve a different bundle for each', async () => {
    const [list, viewer] = await Promise.all([
      client.readResource({ uri: WIDGET_URI }),
      client.readResource({ uri: VIEWER_URI }),
    ]);

    // Vite builds each widget in its own pass; one bundle served twice would
    // mean the entry discovery collapsed them.
    expect((list.contents[0] as { text: string }).text).not.toBe(
      (viewer.contents[0] as { text: string }).text,
    );
  });
});

// =============================================================================
// 2. Tool UI Metadata
// =============================================================================

describe('tool ui metadata', () => {
  it('should point every search tool at the widget resource', async () => {
    const { tools } = await client.listTools();

    expect(tools).toHaveLength(14);
    for (const name of SEARCH_TOOLS) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(uiMeta(tool)?.resourceUri, `${name} is missing _meta.ui.resourceUri`).toBe(WIDGET_URI);
    }
  });

  it('should mirror the resource URI onto the legacy flat key for older hosts', async () => {
    const { tools } = await client.listTools();

    for (const name of SEARCH_TOOLS) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?._meta?.['ui/resourceUri'], `${name} is missing the legacy key`).toBe(WIDGET_URI);
    }
  });

  it('should let the widget call every search tool it paginates', async () => {
    // ChatGPT gates widget-initiated `tools/call` on this compatibility flag
    // (default `false`), while the standard `_meta.ui.visibility` grants the
    // same access by default. Both hosts have to agree that the widget may
    // fetch the next page.
    const { tools } = await client.listTools();

    for (const name of SEARCH_TOOLS) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(
        tool?._meta?.['openai/widgetAccessible'],
        `${name} cannot be called by the widget`,
      ).toBe(true);
    }
  });

  it('should point ris_dokument at the viewer, in both spellings', async () => {
    const { tools } = await client.listTools();
    const dokument = tools.find((tool) => tool.name === 'ris_dokument');

    expect(dokument).toBeDefined();
    expect(uiMeta(dokument)?.resourceUri).toBe(VIEWER_URI);
    expect(dokument?._meta?.['ui/resourceUri']).toBe(VIEWER_URI);
  });

  it('should not let the viewer call ris_dokument from its iframe', async () => {
    // `openai/widgetAccessible` gates the calls a widget issues *itself*. The
    // viewer only ever calls the chunk tool, so the flag would grant an access
    // nothing uses — and cargo-culting it onto a model-called tool is exactly
    // what this assertion exists to stop.
    const { tools } = await client.listTools();
    const dokument = tools.find((tool) => tool.name === 'ris_dokument');

    expect(dokument?._meta?.['openai/widgetAccessible']).toBeUndefined();
  });

  it('should let the viewer call the chunk tool, and keep it out of the model', async () => {
    const { tools } = await client.listTools();
    const chunk = tools.find((tool) => tool.name === 'ris_dokument_abschnitt');

    expect(chunk?._meta?.['openai/widgetAccessible']).toBe(true);
    expect(uiMeta(chunk)).toMatchObject({ visibility: ['app'] });
    // It feeds the viewer that is already open; a resourceUri would invite
    // hosts to render a fresh widget for every section.
    expect(uiMeta(chunk)?.resourceUri).toBeUndefined();
    expect(chunk?._meta?.['ui/resourceUri']).toBeUndefined();
  });

  it('should carry no csp on the tools — hosts read it from the resource', async () => {
    const { tools } = await client.listTools();

    for (const tool of tools) {
      // A tool without `_meta.ui` at all satisfies this just as well.
      expect(uiMeta(tool) ?? {}, `${tool.name} declares csp the host ignores`).not.toHaveProperty(
        'csp',
      );
    }
  });

  it('should set no domain on any tool', async () => {
    const { tools } = await client.listTools();

    for (const tool of tools) {
      expect(uiMeta(tool) ?? {}, `${tool.name} declares a domain`).not.toHaveProperty('domain');
    }
  });
});

// =============================================================================
// 3. Annotations
// =============================================================================

describe('tool annotations', () => {
  it('should mark all 14 tools read-only, open-world and non-destructive', async () => {
    const { tools } = await client.listTools();

    expect(tools).toHaveLength(14);
    for (const tool of tools) {
      expect(tool.annotations, `${tool.name} has wrong annotations`).toMatchObject({
        readOnlyHint: true,
        openWorldHint: true,
        destructiveHint: false,
      });
    }
  });
});
