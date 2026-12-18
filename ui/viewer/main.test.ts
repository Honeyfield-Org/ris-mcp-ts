/**
 * Mount behaviour of the widget entry, with the host stubbed out.
 *
 * Covers what only the entry decides: which rung of the first-render ladder
 * ends up on screen, what it costs in tool calls, and what survives a failure.
 * `main.ts` runs on import, so every case starts from a fresh module instance
 * and a fresh page shell.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BIG_DOKUMENTNUMMER,
  BIG_OUTLINE,
  BIG_TOTAL,
  bigChunk,
  DECISION_OUTLINE,
  documentResult,
  GAZETTE_OUTLINE,
  GAZETTE_TOTAL,
  LONG_TOTAL,
  NORM_MARKDOWN,
} from '../__fixtures__/document-chunks.js';
import type { Bridge, BridgeOptions, ToolPayload } from '../shared/bridge.js';

import { COPY } from './copy.js';
import type { DocumentChunk, DocumentResult } from './viewmodel.js';

/** Captured from the mount so a test can play the host's part. */
let deliver: BridgeOptions['onToolResult'];
let deliverInput: BridgeOptions['onToolInput'];
let deliverContext: BridgeOptions['onHostContext'];
let handshake: Promise<Bridge>;
/** Ends the handshake, so a test can decide what arrives before it does. */
let connect: () => Promise<void>;

const bridge: Bridge = {
  callTool: vi.fn(),
  openLink: vi.fn(async () => true),
  sendPrompt: vi.fn(async () => true),
  requestDisplayMode: vi.fn(async () => 'inline' as const),
};

// Only `connectBridge` is replaced: `readMountInput` is the real one, so the
// ChatGPT-global case below exercises the code that runs in a host.
vi.mock('../shared/bridge.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  connectBridge: vi.fn((options: BridgeOptions) => {
    deliver = options.onToolResult;
    deliverInput = options.onToolInput;
    deliverContext = options.onHostContext;
    return handshake;
  }),
}));

// =============================================================================
// A scroll container the widget can observe
// =============================================================================

interface FakeObserver {
  callback: IntersectionObserverCallback;
  targets: Element[];
  active: boolean;
}

const observers: FakeObserver[] = [];

/** jsdom implements no IntersectionObserver, so the sentinel gets a stand-in. */
class TestIntersectionObserver {
  private readonly record: FakeObserver;

  constructor(callback: IntersectionObserverCallback) {
    this.record = { callback, targets: [], active: true };
    observers.push(this.record);
  }

  observe(target: Element): void {
    this.record.targets.push(target);
  }

  unobserve(): void {
    /* the widget only ever disconnects */
  }

  disconnect(): void {
    this.record.active = false;
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

/**
 * Observers still watching something inside the widget on screen.
 *
 * Scoped to the current shell on purpose: `vi.resetModules()` leaves every
 * earlier module instance subscribed to the same jsdom `document`, and their
 * `visibilitychange` handlers still create observers over their own detached
 * elements. Only the ones watching the live shell are this widget's.
 */
function liveObservers(): FakeObserver[] {
  const shell = view();
  return observers.filter(
    (observer) => observer.active && observer.targets.some((target) => shell.contains(target)),
  );
}

function fire(observer: FakeObserver): void {
  observer.callback(
    observer.targets.map(
      (target) => ({ isIntersecting: true, target }) as unknown as IntersectionObserverEntry,
    ),
    observer as unknown as IntersectionObserver,
  );
}

/** Scroll the sentinel into view, the way reading to the end of the text does. */
async function scrollToEnd(): Promise<void> {
  const observer = liveObservers().at(-1);
  if (!observer) throw new Error('nothing is watching for the end of the text');

  fire(observer);
  await settle();
}

/**
 * Deliver another intersection from whatever is still watching.
 *
 * A real host keeps calling back for as long as the sentinel is in view, so an
 * observer the widget re-armed on the same offset would fire again here.
 */
async function scrollAgain(): Promise<void> {
  for (const observer of liveObservers()) fire(observer);
  await settle();
}

/** Put the tab in the background, or bring it back. */
async function setVisibility(state: 'hidden' | 'visible'): Promise<void> {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
  await settle();
}

// =============================================================================
// Payloads
// =============================================================================

/** A mounting result as a host delivering content blocks hands it over. */
function payload(overrides: Partial<ToolPayload> = {}): ToolPayload {
  return {
    structuredContent: null,
    source: 'missing',
    text: NORM_MARKDOWN,
    isError: false,
    ...overrides,
  };
}

/**
 * The same mounting result as claude.ai hands it over: structured content, no
 * content blocks.
 */
function structuredPayload(overrides: Partial<DocumentResult> = {}): ToolPayload {
  return {
    structuredContent: documentResult(overrides),
    source: 'toolresult',
    text: '',
    isError: false,
  };
}

/** What a host that delivered no data at all replays. */
function emptyPayload(): ToolPayload {
  return payload({ text: '' });
}

/** A section as `ris_dokument_abschnitt` answers it. */
function section(overrides: Partial<DocumentChunk> = {}): ToolPayload {
  const chunk: DocumentChunk = {
    text: '# Titel\n\n## Inhalt\n\nErster Abschnitt.',
    total_length: LONG_TOTAL,
    next_offset: 37,
    outline: DECISION_OUTLINE,
    source_url: 'https://www.ris.bka.gv.at/Dokumente/Bvwg/BVWGT_1/BVWGT_1.html',
    ...overrides,
  };

  return { structuredContent: chunk, source: 'toolresult', text: chunk.text, isError: false };
}

/** Install a host that already holds a viewer snapshot. */
function hostHolding(snapshot: unknown, extra: Record<string, unknown> = {}, version = 2): void {
  Object.assign(globalThis, {
    openai: {
      widgetState: { privateContent: { risViewer: { version, payload: snapshot } } },
      setWidgetState: vi.fn(),
      ...extra,
    },
  });
}

async function mount(): Promise<void> {
  vi.resetModules();
  await import('./main.js');
}

/** Let the handshake's `.then` and everything it queues run. */
async function settle(): Promise<void> {
  for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
}

function view(): HTMLElement {
  return document.getElementById('ris-view') as HTMLElement;
}

function text(): string {
  return view().querySelector('.ris-doc-text')?.textContent ?? '';
}

function noticeTitle(): string | undefined {
  return document.querySelector('.ris-notice-title')?.textContent ?? undefined;
}

function sentinelOffset(): string | undefined {
  return view().querySelector<HTMLElement>('.ris-doc-sentinel')?.dataset.offset;
}

function loadingLabel(): HTMLElement | null {
  return view().querySelector<HTMLElement>('.ris-doc-loading');
}

function railLabels(): string[] {
  return [...view().querySelectorAll('.ris-outline-jump')].map(
    (jump) => jump.firstChild?.textContent ?? '',
  );
}

function fullscreenToggle(): HTMLButtonElement | undefined {
  return [...view().querySelectorAll('button')].find(
    (node) => node.textContent === COPY.openFullscreen,
  );
}

function calls(): unknown[] {
  return (bridge.callTool as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0]);
}

function answersWith(payload: ToolPayload | Error): void {
  const mock = bridge.callTool as ReturnType<typeof vi.fn>;
  if (payload instanceof Error) mock.mockRejectedValue(payload);
  else mock.mockResolvedValue(payload);
}

/** Hold the next call open, so a second one can be attempted while it runs. */
function answersWhenTold(): (payload: ToolPayload) => Promise<void> {
  let release: (payload: ToolPayload) => void;
  const held = new Promise<ToolPayload>((resolve) => {
    release = resolve;
  });

  (bridge.callTool as ReturnType<typeof vi.fn>).mockReturnValue(held);

  return async (payload) => {
    release(payload);
    await settle();
  };
}

/** What the host answers the next `requestDisplayMode` with. */
function grantsMode(mode: 'inline' | 'fullscreen'): void {
  (bridge.requestDisplayMode as ReturnType<typeof vi.fn>).mockResolvedValue(mode);
}

/** Hold a display-mode request open, the way a host that never answers does. */
function answersModeWhenTold(): (mode: 'inline' | 'fullscreen') => Promise<void> {
  let release: (mode: 'inline' | 'fullscreen') => void;
  const held = new Promise<'inline' | 'fullscreen'>((resolve) => {
    release = resolve;
  });

  (bridge.requestDisplayMode as ReturnType<typeof vi.fn>).mockReturnValue(held);

  return async (mode) => {
    release(mode);
    await settle();
  };
}

/** A payload that is not a section, which the viewer reports and does not adopt. */
function nonsense(): ToolPayload {
  return {
    structuredContent: { nichts: 'brauchbar' },
    source: 'toolresult',
    text: '',
    isError: false,
  };
}

beforeEach(() => {
  document.body.innerHTML =
    '<p id="nojs-marker"></p><main id="ris-view"></main><div id="ris-status"></div><div id="ris-loading-announcement" role="status"></div>';
  observers.length = 0;
  vi.stubGlobal('IntersectionObserver', TestIntersectionObserver);

  let ready: (connected: Bridge) => void;
  handshake = new Promise<Bridge>((resolve) => {
    ready = resolve;
  });
  connect = async () => {
    ready(bridge);
    await settle();
  };
  answersWith(section());
  // `clearAllMocks` keeps implementations, so the answer a test scripted would
  // otherwise outlive it.
  grantsMode('inline');
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).openai;
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// =============================================================================
// Rung 1 — the text block of the mounting result
// =============================================================================

describe('rung 1: the mounting result carries the text', () => {
  it('renders the document without asking the server for anything', async () => {
    // The whole first-render thesis: `ris_dokument` declares no
    // `structuredContent`, and its text block reaches the widget regardless.
    await mount();
    deliver(payload());
    await connect();

    expect(text()).toContain('§ 1295.');
    expect(bridge.callTool).not.toHaveBeenCalled();
  });

  it('hides the marker that says the bundle never ran', async () => {
    await mount();

    expect(document.getElementById('nojs-marker')?.hidden).toBe(true);
  });

  it('replaces the mount text with the canonical section immediately at mount', async () => {
    // The mounting response is a truncated prefix with no length and no
    // outline, so the first section the viewer fetches supersedes it whole —
    // and it fetches it as soon as it has a host, not when the reader scrolls.
    await mount();
    deliverInput?.({ dokumentnummer: 'NOR12019037' });
    deliver(payload());
    expect(sentinelOffset()).toBe('0');

    await connect();

    expect(text()).toContain('Erster Abschnitt.');
    expect(text()).not.toContain('§ 1295.');
    expect(sentinelOffset()).toBe('37');
  });

  it('does not fire at mount for a document it cannot name', async () => {
    // A text block carries no identifier and no tool input arrived, so there is
    // nothing to address a section call to. The mount run stays what is on
    // screen, and no control promises more of it.
    await mount();
    deliver(payload());
    await connect();

    expect(bridge.callTool).not.toHaveBeenCalled();
    expect(text()).toContain('§ 1295.');
    expect(view().querySelector('.ris-doc-sentinel')).toBeNull();
  });

  it('reports a failed document load with the prose the server sent', async () => {
    await mount();
    await connect();
    deliver(payload({ isError: true, text: 'Dokument NOR1 wurde nicht gefunden.' }));

    expect(noticeTitle()).toBe(COPY.documentErrorTitle);
    expect(document.querySelector('.ris-notice-detail')?.textContent).toBe(
      'Dokument NOR1 wurde nicht gefunden.',
    );
  });
});

// =============================================================================
// Rung 1 — the same result through the structured channel
// =============================================================================

describe('rung 1: the mounting result arrives as structured content', () => {
  it('renders the document before it has a host, then fetches its first section', async () => {
    // claude.ai delivers neither content blocks nor tool input to a widget. Its
    // one measured channel carries the text itself, so the first render costs
    // nothing and happens before the handshake resolves (Live-Befund
    // 2026-08-02); the canonical series replaces it as soon as there is a host.
    await mount();
    deliver(structuredPayload());
    expect(text()).toContain('§ 1295.');
    expect(bridge.callTool).not.toHaveBeenCalled();

    await connect();

    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'BVWGT_1', offset: 0 } },
    ]);
    expect(text()).toContain('Erster Abschnitt.');
  });

  it('fires the first section call at mount, before any scrolling', async () => {
    // #92: the outline arrives with the offset-0 section, and a document whose
    // outline blew the mount budget carries none. Waiting for the sentinel left
    // the rail invisible until the reader had scrolled the whole mount run.
    answersWith(section({ outline: GAZETTE_OUTLINE, total_length: GAZETTE_TOTAL }));

    await mount();
    deliver(structuredPayload({ outline: undefined, total_length: GAZETTE_TOTAL }));
    expect(railLabels()).toEqual([]);

    await connect();

    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'BVWGT_1', offset: 0 } },
    ]);
    expect(text()).toContain('Erster Abschnitt.');
    expect(railLabels()).toContain('Steuersätze');
  });

  it('fires it for a document that only arrives after the handshake', async () => {
    // The other order: the host had nothing to deliver during the handshake, so
    // the ladder ended in its notice and the result replaces it later. The
    // eager call cannot ride on the handshake here — it has already resolved.
    await mount();
    await connect();
    expect(noticeTitle()).toBe(COPY.degradedTitle);

    deliver(structuredPayload());
    await settle();

    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'BVWGT_1', offset: 0 } },
    ]);
    expect(text()).toContain('Erster Abschnitt.');
  });

  it('draws the outline rail and the progress from the same payload', async () => {
    // A mount payload that carried its outline draws the rail with no call at
    // all; the eager section then supersedes the text without taking it away.
    answersWith(section({ outline: GAZETTE_OUTLINE, total_length: GAZETTE_TOTAL }));

    await mount();
    deliver(structuredPayload({ outline: GAZETTE_OUTLINE, total_length: GAZETTE_TOTAL }));
    expect(railLabels()).toContain('Steuersätze');
    expect(bridge.callTool).not.toHaveBeenCalled();

    await connect();

    expect(railLabels()).toContain('Steuersätze');
    expect(view().querySelector('.ris-doc-progress')?.textContent).toMatch(/geladen$/);
    expect(calls()).toHaveLength(1);
  });

  it('names the document, so the reader can keep scrolling', async () => {
    // The finding this fixes: with no identifier from any channel the viewer
    // renders no sentinel at all, and the document ends after the first 25 000
    // characters however far the reader scrolls.
    await mount();
    deliver(structuredPayload());
    await connect();

    expect(sentinelOffset()).toBe('37');
    await scrollToEnd();

    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'BVWGT_1', offset: 0 } },
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'BVWGT_1', offset: 37 } },
    ]);
    expect(text()).toContain('Erster Abschnitt.');
  });

  it('repeats an explicitly supplied URL alongside the document number', async () => {
    const url = 'https://www.ris.bka.gv.at/Dokumente/other.html';
    await mount();
    deliver(structuredPayload({ via_url: true, source_url: url }));
    await connect();
    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'BVWGT_1', url, offset: 0 } },
    ]);
  });

  it('addresses a document with no Dokumentnummer by its source URL', async () => {
    const url = 'https://www.ris.bka.gv.at/Dokumente/Bvwg/BVWGT_1/BVWGT_1.html';

    await mount();
    deliver(structuredPayload({ dokumentnummer: undefined, source_url: url }));
    await connect();

    expect(calls()).toEqual([{ name: 'ris_dokument_abschnitt', arguments: { url, offset: 0 } }]);
  });

  it('prefers the structured payload over the text block when a host sends both', async () => {
    await mount();
    deliver({ ...structuredPayload(), text: 'Etwas ganz anderes.' });

    // Identical strings on the wire, so the choice shows only in what comes with
    // them — here, the identifier the section call is addressed to.
    expect(text()).toContain('§ 1295.');

    await connect();

    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'BVWGT_1', offset: 0 } },
    ]);
    expect(sentinelOffset()).toBe('37');
  });

  it('keeps the text on screen when the structured payload is unusable', async () => {
    await mount();
    deliver(payload({ structuredContent: { text: '', total_length: 0 } }));
    await connect();

    expect(text()).toContain('§ 1295.');
  });
});

// =============================================================================
// Rung 2 — the document named by the tool input
// =============================================================================

describe('rung 2: only the arguments of the mounting call arrive', () => {
  it('loads the opening section of the document it was told about', async () => {
    await mount();
    deliverInput?.({ dokumentnummer: 'NOR12019037' });
    deliver(emptyPayload());
    await connect();

    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'NOR12019037', offset: 0 } },
    ]);
    expect(text()).toContain('Erster Abschnitt.');
  });

  it('takes the arguments from the ChatGPT global when no event fires', async () => {
    Object.assign(globalThis, { openai: { toolInput: { dokumentnummer: 'NOR12019037' } } });

    await mount();
    deliver(emptyPayload());
    await connect();

    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'NOR12019037', offset: 0 } },
    ]);
  });

  it('addresses a document opened by URL by that URL', async () => {
    const url = 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR1/NOR1.html';
    answersWith(section({ dokumentnummer: undefined }));

    await mount();
    deliverInput?.({ url });
    deliver(emptyPayload());
    await connect();

    // The response's own `dokumentnummer` is optional and absent here; what the
    // viewer called with is what identifies the document.
    expect(calls()).toEqual([{ name: 'ris_dokument_abschnitt', arguments: { url, offset: 0 } }]);
    expect(text()).toContain('Erster Abschnitt.');
  });
});

// =============================================================================
// Rung 4 — nothing anywhere
// =============================================================================

describe('rung 4: no data on any channel', () => {
  it('says so instead of showing an empty box', async () => {
    await mount();
    deliver(emptyPayload());
    await connect();

    expect(noticeTitle()).toBe(COPY.degradedTitle);
    expect(document.querySelector('.ris-notice-detail')?.textContent).toBe(COPY.textInChat);
    expect(bridge.callTool).not.toHaveBeenCalled();
  });

  it('reports a handshake the host never completed', async () => {
    handshake = Promise.reject(new Error('kein Host'));
    handshake.catch(() => undefined);

    await mount();
    await settle();

    expect(noticeTitle()).toBe(COPY.connectFailedTitle);
  });
});

// =============================================================================
// Lazy loading and the expired session
// =============================================================================

describe('loading further sections', () => {
  async function openDocument(): Promise<void> {
    await mount();
    deliverInput?.({ dokumentnummer: 'NOR1' });
    deliver(emptyPayload());
    await connect();
  }

  it('appends the next section and moves the sentinel forward', async () => {
    await openDocument();
    expect(sentinelOffset()).toBe('37');

    answersWith(section({ text: 'Zweiter Abschnitt.', next_offset: 55, outline: undefined }));
    await scrollToEnd();

    expect(text()).toContain('Erster Abschnitt.');
    expect(text()).toContain('Zweiter Abschnitt.');
    expect(sentinelOffset()).toBe('55');
  });

  it('asks for one section at a time', async () => {
    await openDocument();
    answersWith(section({ text: 'Zweiter Abschnitt.', next_offset: 55, outline: undefined }));

    await scrollToEnd();
    await scrollToEnd();

    // Two intersections, two sections — never a burst of calls for the same one.
    expect(calls()).toHaveLength(3);
    expect(calls()[1]).toMatchObject({ arguments: { offset: 37 } });
    expect(calls()[2]).toMatchObject({ arguments: { offset: 55 } });
  });

  it('stops watching once the document ends', async () => {
    await openDocument();

    answersWith(section({ text: 'Letzter Abschnitt.', next_offset: null, outline: undefined }));
    await scrollToEnd();

    expect(view().querySelector('.ris-doc-sentinel')).toBeNull();
  });

  it('keeps the text already read when the session is gone', async () => {
    await openDocument();
    expect(text()).toContain('Erster Abschnitt.');

    answersWith(new Error('session gone'));
    await scrollToEnd();

    expect(text()).toContain('Erster Abschnitt.');
    expect(noticeTitle()).toBe(COPY.sessionExpired);
    // Every further call would fail the same way, and a control that cannot
    // work is worse than none.
    expect(view().querySelector('.ris-doc-sentinel')).toBeNull();
  });

  it('leaves the section on screen unchanged when a payload is not a section', async () => {
    await openDocument();

    answersWith(nonsense());
    await scrollToEnd();

    expect(text()).toContain('Erster Abschnitt.');
    expect(noticeTitle()).toBe(COPY.invalidPayloadTitle);
    expect(document.querySelector('.ris-notice-detail')?.textContent).toBe(COPY.sectionUnchanged);
  });

  it('asks for a failing section exactly once, and offers a manual retry', async () => {
    await openDocument();

    answersWith(nonsense());
    await scrollToEnd();
    expect(calls()).toHaveLength(2);

    // The sentinel is gone, so there is nothing left to fire; a host that kept
    // reporting the old one in view must not produce a second attempt either.
    expect(liveObservers()).toHaveLength(0);
    await scrollAgain();

    expect(calls()).toHaveLength(2);
    expect(view().querySelector('.ris-doc-gap button')).not.toBeNull();
  });

  it('retries the failed section when the reader presses the gap marker', async () => {
    await openDocument();
    answersWith(nonsense());
    await scrollToEnd();

    answersWith(section({ text: 'Doch noch da.', next_offset: null, outline: undefined }));
    view().querySelector<HTMLButtonElement>('.ris-doc-gap button')?.click();
    await settle();

    expect(calls()).toHaveLength(3);
    expect(calls()[2]).toMatchObject({ arguments: { offset: 37 } });
    expect(text()).toContain('Doch noch da.');
    expect(view().querySelector('.ris-doc-gap')).toBeNull();
  });

  it('stops watching while a section is in flight', async () => {
    await openDocument();
    const finish = answersWhenTold();

    await scrollToEnd();
    // Nothing is left to report an intersection during the call, which is what
    // keeps fast scrolling from turning into a burst of requests.
    expect(liveObservers()).toHaveLength(0);
    await scrollAgain();
    expect(calls()).toHaveLength(2);

    await finish(section({ text: 'Zweiter Abschnitt.', next_offset: null, outline: undefined }));
    expect(text()).toContain('Zweiter Abschnitt.');
  });

  it('shows prefetch immediately and announces it only after one second', async () => {
    await openDocument();
    vi.useFakeTimers();
    const region = document.getElementById('ris-loading-announcement');
    const finish = answersWhenTold();

    await scrollToEnd();

    // #93: the prefetch fires 2 000 pixels before the end of the text, so the
    // reader is still several screens away when the call starts and nothing on
    // screen would otherwise say that more is coming.
    expect(loadingLabel()?.textContent).toBe(COPY.loadingMore);
    expect(loadingLabel()?.getAttribute('aria-hidden')).toBe('true');
    vi.advanceTimersByTime(999);
    expect(region?.textContent).toBe('');
    vi.advanceTimersByTime(1);
    expect(region?.textContent).toBe(COPY.loadingMore);
    // A targeted insert, not a re-render: re-rendering here would re-arm the
    // observer this very call disarmed, and one section at a time would go.
    expect(liveObservers()).toHaveLength(0);

    await finish(section({ text: 'Zweiter Abschnitt.', next_offset: null, outline: undefined }));

    expect(loadingLabel()).toBeNull();
    expect(document.getElementById('ris-loading-announcement')).toBe(region);
    expect(region?.textContent).toBe('');
    expect(text()).toContain('Zweiter Abschnitt.');
  });

  it('keeps a quick successful prefetch silent', async () => {
    await openDocument();
    vi.useFakeTimers();
    const region = document.getElementById('ris-loading-announcement');
    const finish = answersWhenTold();
    await scrollToEnd();
    expect(region?.textContent).toBe('');
    await finish(section({ next_offset: null }));
    vi.advanceTimersByTime(1000);
    expect(region?.textContent).toBe('');
  });

  it('cancels the announcement when the section fails quickly', async () => {
    await openDocument();
    vi.useFakeTimers();
    const finish = answersWhenTold();

    await scrollToEnd();
    expect(loadingLabel()?.textContent).toBe(COPY.loadingMore);

    await finish(nonsense());
    vi.advanceTimersByTime(1000);
    expect(document.getElementById('ris-loading-announcement')?.textContent).toBe('');

    // The failure semantics are the existing ones — a notice under the text and
    // the gap marker as the way back. What must not survive is a label that
    // promises a section which is no longer coming.
    expect(loadingLabel()).toBeNull();
    expect(noticeTitle()).toBe(COPY.invalidPayloadTitle);
    expect(view().querySelector('.ris-doc-gap button')).not.toBeNull();
  });

  it('keeps the eager opening-section call silent however long it takes', async () => {
    vi.useFakeTimers();
    const region = document.getElementById('ris-loading-announcement');
    const writes: string[] = [];
    new MutationObserver(() => {
      if (region?.textContent) writes.push(region.textContent);
    }).observe(region as HTMLElement, { childList: true, characterData: true, subtree: true });
    const finish = answersWhenTold();

    await mount();
    deliver(structuredPayload());
    await connect();

    // The call the mount makes by itself, for the canonical copy of text that is
    // already on screen: the reader asked for nothing and nothing new arrives,
    // so there is nothing to announce — not after one second, not ever.
    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'BVWGT_1', offset: 0 } },
    ]);
    vi.advanceTimersByTime(1500);
    await settle();
    expect(region?.textContent).toBe('');

    await finish(section());
    expect(writes).toEqual([]);
    expect(region?.textContent).toBe('');
  });

  it('asks for one section at a time, however often the reader presses', async () => {
    await openDocument();
    answersWith(nonsense());
    await scrollToEnd();

    const gap = (): HTMLButtonElement | null =>
      view().querySelector<HTMLButtonElement>('.ris-doc-gap button');
    const finish = answersWhenTold();

    gap()?.click();
    await settle();
    expect(document.getElementById('ris-loading-announcement')?.textContent).toBe(COPY.loadingMore);
    expect(calls()).toHaveLength(3);

    // A second press while the first request is still open. Only the in-flight
    // guard stands between this and two concurrent calls for the same section —
    // the observer is not involved at all here.
    gap()?.click();
    await settle();
    expect(calls()).toHaveLength(3);

    await finish(section({ text: 'Doch noch da.', next_offset: null, outline: undefined }));
    expect(text()).toContain('Doch noch da.');
  });

  it('stops watching while the tab is in the background and resumes after', async () => {
    await openDocument();
    expect(liveObservers()).toHaveLength(1);

    await setVisibility('hidden');
    expect(liveObservers()).toHaveLength(0);

    await setVisibility('visible');
    expect(liveObservers()).toHaveLength(1);
    expect(calls()).toHaveLength(1);
  });
});

describe('jumping while a section is loading', () => {
  const railed = {
    text: '# Titel\n\n## Inhalt\n\nErster Abschnitt.',
    total_length: GAZETTE_TOTAL,
    next_offset: 37,
    outline: GAZETTE_OUTLINE,
  };

  it('announces a queued jump immediately and runs it when the prefetch settles', async () => {
    await mount();
    deliverInput?.({ dokumentnummer: 'NOR1' });
    deliver(emptyPayload());
    answersWith(section(railed));
    await connect();

    vi.useFakeTimers();
    const finish = answersWhenTold();
    await scrollToEnd();

    // The click lands while the prefetch is open: dropping it would leave a
    // button that does nothing, and a stale target that scrolls the reader away
    // when an unrelated section arrives later.
    view().querySelectorAll<HTMLButtonElement>('.ris-outline-jump')[3].click();
    await settle();
    const region = document.getElementById('ris-loading-announcement');
    expect(region?.textContent).toBe(COPY.loadingSection);
    vi.advanceTimersByTime(1000);
    expect(region?.textContent).toBe(COPY.loadingSection);
    expect(calls()).toHaveLength(2);

    await finish(section({ ...railed, text: 'Nachgeladen.', next_offset: null }));

    expect(calls()).toHaveLength(3);
    expect(calls()[2]).toMatchObject({ arguments: { offset: GAZETTE_OUTLINE[3].offset } });
  });
});

// =============================================================================
// Reopening a conversation
// =============================================================================

describe('reopening a conversation', () => {
  const snapshot = {
    dokumentnummer: 'NOR12019037',
    title: 'BVwG W176 2342256-1',
    totalLength: LONG_TOTAL,
    anchorOffset: 737,
    anchorLabel: 'Spruch',
    outline: DECISION_OUTLINE,
  };

  it('restores the chrome and asks for the section the reader was on', async () => {
    hostHolding(snapshot);
    answersWith(section({ text: 'Der Spruch.', next_offset: null, outline: undefined }));

    await mount();
    deliver(emptyPayload());
    await connect();

    expect(view().querySelector('.ris-doc-title')?.textContent).toBe('BVwG W176 2342256-1');
    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'NOR12019037', offset: 737 } },
    ]);
    expect(text()).toContain('Der Spruch.');
  });

  it('keeps the restored chrome and says the session is gone when the call fails', async () => {
    hostHolding(snapshot);
    answersWith(new Error('session gone'));

    await mount();
    deliver(emptyPayload());
    await connect();

    // The user sees which document, its structure and where they were — and is
    // told to ask for it again in the chat.
    expect(view().querySelector('.ris-doc-title')?.textContent).toBe('BVwG W176 2342256-1');
    expect(noticeTitle()).toBe(COPY.sessionExpired);
  });

  it('restarts at the opening section when the offsets shifted under the snapshot', async () => {
    // The same document measures differently depending on which branch supplied
    // its metadata header, so a stored offset can land thousands of characters
    // off. A `total_length` that does not match is how the viewer notices.
    hostHolding(snapshot);
    answersWith(section({ text: 'Verschoben.', total_length: LONG_TOTAL + 4567 }));

    await mount();
    deliver(emptyPayload());
    await connect();

    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'NOR12019037', offset: 737 } },
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'NOR12019037', offset: 0 } },
    ]);
  });

  it('lets a host that still has the text win over the snapshot', async () => {
    hostHolding(snapshot);

    await mount();
    deliver(payload());
    await connect();

    expect(text()).toContain('§ 1295.');
    expect(bridge.callTool).not.toHaveBeenCalled();
  });

  it('lets a structured replay win over the snapshot', async () => {
    // The claude.ai reopen: the host has both a snapshot and a replay of the
    // mounting result, and that replay carries the document in its structured
    // payload rather than in content blocks.
    hostHolding(snapshot);

    await mount();
    deliver(structuredPayload());
    expect(text()).toContain('§ 1295.');

    await connect();

    // Fresh data wins whole: the stored reading position is not restored — the
    // one call opens the document that just arrived at its first section, and
    // the header names it rather than the one the snapshot remembers.
    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'BVWGT_1', offset: 0 } },
    ]);
    expect(view().querySelector('.ris-doc-title')?.textContent).toBe('Titel');
    expect(text()).toContain('Erster Abschnitt.');
  });

  it('keeps the canonical section when a stripped replay arrives after it', async () => {
    hostHolding(snapshot);
    answersWith(section({ text: 'Der Spruch.', next_offset: null, outline: undefined }));

    await mount();
    await connect();
    deliver(emptyPayload());

    // A host replaying the mounting result without its content says nothing the
    // viewer does not already know better.
    expect(text()).toContain('Der Spruch.');
    expect(noticeTitle()).toBeUndefined();
  });

  it('ignores a snapshot that is not a document', async () => {
    hostHolding({ total_hits: 3, documents: [] });

    await mount();
    deliver(emptyPayload());
    await connect();

    expect(noticeTitle()).toBe(COPY.degradedTitle);
  });

  it('restores nothing when the handshake failed', async () => {
    hostHolding(snapshot);
    handshake = Promise.reject(new Error('kein Host'));
    handshake.catch(() => undefined);

    await mount();
    await settle();

    // A document whose buttons cannot reach a host would be worse than the
    // notice that says so.
    expect(noticeTitle()).toBe(COPY.connectFailedTitle);
    expect(view().querySelector('.ris-doc-title')).toBeNull();
  });

  it('returns to the stored position even when the host also names the document', async () => {
    // The host that stores snapshots is the same one that delivers the
    // arguments, so taking rung 2 blindly would make the reading position
    // unreachable in the only host that has one.
    hostHolding(snapshot);
    answersWith(section({ text: 'Der Spruch.', next_offset: null, outline: undefined }));

    await mount();
    deliverInput?.({ dokumentnummer: 'NOR12019037' });
    deliver(emptyPayload());
    await connect();

    expect(view().querySelector('.ris-doc-title')?.textContent).toBe('BVwG W176 2342256-1');
    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'NOR12019037', offset: 737 } },
    ]);
  });

  it.each([
    [1, 737],
    [2, 0],
  ])(
    'restores a number-only v%i snapshot with mixed input at offset %i',
    async (version, offset) => {
      const setWidgetState = vi.fn();
      const key = {
        dokumentnummer: snapshot.dokumentnummer,
        url: 'https://www.ris.bka.gv.at/Dokumente/doc.html',
      };
      hostHolding(snapshot, { setWidgetState }, version);
      await mount();
      deliverInput?.(key);
      deliver(emptyPayload());
      await connect();
      expect(calls()).toEqual([{ name: 'ris_dokument_abschnitt', arguments: { ...key, offset } }]);
      expect(setWidgetState).toHaveBeenLastCalledWith({
        privateContent: { risViewer: { version: 2, payload: expect.objectContaining(key) } },
      });
    },
  );

  it('discards a stored position for the same number opened from another URL', async () => {
    hostHolding({ ...snapshot, url: 'https://www.ris.bka.gv.at/Dokumente/other.html' });
    await mount();
    deliverInput?.({ dokumentnummer: snapshot.dokumentnummer });
    deliver(emptyPayload());
    await connect();
    expect(calls()).toEqual([
      {
        name: 'ris_dokument_abschnitt',
        arguments: { dokumentnummer: snapshot.dokumentnummer, offset: 0 },
      },
    ]);
  });

  it('ignores a stored position that belongs to a different document', async () => {
    hostHolding(snapshot);

    await mount();
    deliverInput?.({ dokumentnummer: 'NOR99999999' });
    deliver(emptyPayload());
    await connect();

    // Fresh data wins: the new document opens at its first section and the old
    // title never appears.
    expect(calls()).toEqual([
      { name: 'ris_dokument_abschnitt', arguments: { dokumentnummer: 'NOR99999999', offset: 0 } },
    ]);
    expect(view().querySelector('.ris-doc-title')?.textContent).toBe('Titel');
  });
});

describe('a handshake that fails after the document is on screen', () => {
  it('says so under the text and stops offering sections it cannot load', async () => {
    handshake = Promise.reject(new Error('kein Host'));
    handshake.catch(() => undefined);

    await mount();
    deliverInput?.({ dokumentnummer: 'NOR1' });
    deliver(payload());
    await settle();

    // The text stays; what goes is the promise that more of it can be fetched.
    expect(text()).toContain('§ 1295.');
    expect(noticeTitle()).toBe(COPY.connectFailedTitle);
    expect(view().querySelector('.ris-doc-sentinel')).toBeNull();
  });

  it('does not offer a RIS link it has no host to open', async () => {
    handshake = Promise.reject(new Error('kein Host'));
    handshake.catch(() => undefined);

    await mount();
    deliverInput?.({ dokumentnummer: 'NOR1' });
    deliver(payload());
    await settle();

    const link = view().querySelector<HTMLButtonElement>('.ris-doc-metadata .ris-link');
    expect(link?.disabled).toBe(true);
  });

  it('offers the links again once a handshake does complete', async () => {
    // The mounting result normally arrives *during* the handshake, so the first
    // render happens before there is a host — the links must not stay dead.
    await mount();
    deliver(payload());
    expect(view().querySelector<HTMLButtonElement>('.ris-doc-metadata .ris-link')?.disabled).toBe(
      true,
    );

    await connect();

    expect(view().querySelector<HTMLButtonElement>('.ris-doc-metadata .ris-link')?.disabled).toBe(
      false,
    );
  });
});

// =============================================================================
// Storing the reading position
// =============================================================================

describe('storing what is on screen', () => {
  it('hands the host structure and a reading position, never the text', async () => {
    const setWidgetState = vi.fn();
    hostHolding(null, { setWidgetState });

    await mount();
    deliverInput?.({ dokumentnummer: 'NOR12019037' });
    deliver(emptyPayload());
    await connect();

    expect(setWidgetState).toHaveBeenLastCalledWith({
      privateContent: {
        risViewer: {
          version: 2,
          payload: {
            dokumentnummer: 'NOR12019037',
            title: 'Titel',
            totalLength: LONG_TOTAL,
            anchorOffset: 0,
            anchorLabel: null,
            outline: DECISION_OUTLINE,
          },
        },
      },
    });
  });

  it('does not write again for a section that changes nothing it stores', async () => {
    const setWidgetState = vi.fn();
    hostHolding(null, { setWidgetState });

    await mount();
    deliverInput?.({ dokumentnummer: 'NOR12019037' });
    deliver(emptyPayload());
    await connect();
    const afterFirstRender = setWidgetState.mock.calls.length;

    answersWith(section({ text: 'Zweiter Abschnitt.', next_offset: 55, outline: undefined }));
    await scrollToEnd();

    // Appending a section changes the text on screen and nothing in the
    // snapshot, which stores structure and a reading position.
    expect(setWidgetState.mock.calls.length).toBe(afterFirstRender);
  });

  it('drops the outline rather than the whole snapshot when it does not fit', async () => {
    const setWidgetState = vi.fn();
    hostHolding(null, { setWidgetState });
    const huge = Array.from({ length: 2000 }, (_entry, index) => ({
      level: 2,
      label: `Abschnitt mit einer ziemlich langen Überschrift Nummer ${index}`,
      offset: index * 100,
      span: 100,
    }));
    answersWith(section({ outline: huge }));

    await mount();
    deliverInput?.({ dokumentnummer: 'NOR12019037' });
    deliver(emptyPayload());
    await connect();

    const stored = setWidgetState.mock.lastCall?.[0] as {
      privateContent: { risViewer: { payload: Record<string, unknown> } };
    };
    expect(stored.privateContent.risViewer.payload).not.toHaveProperty('outline');
    expect(stored.privateContent.risViewer.payload.dokumentnummer).toBe('NOR12019037');
  });
});

// =============================================================================
// Host context
// =============================================================================

describe('the height the host allows', () => {
  it('takes the container height and re-renders against it', async () => {
    await mount();
    deliver(payload());
    await connect();
    expect(view().style.height).toBe('640px');

    deliverContext?.({ containerDimensions: { height: 420, width: 800 } });

    expect(view().style.height).toBe('420px');
  });

  it('keeps the pane height when a delta carries no dimensions', async () => {
    await mount();
    deliver(payload());
    await connect();
    deliverContext?.({ containerDimensions: { height: 420, width: 800 } });
    expect(view().style.height).toBe('420px');

    // A host-context change carries only the fields that changed. Recomputing
    // the height from one that says nothing about the container answered "no
    // dimensions" with the fallback and collapsed a sized pane to 640 pixels.
    deliverContext?.({ displayMode: 'fullscreen' });

    expect(view().style.height).toBe('420px');
  });
});

// =============================================================================
// The fullscreen display mode
// =============================================================================

describe('the fullscreen display mode', () => {
  /** A document on screen, and a host that has a fullscreen mode to give. */
  async function openWithFullscreen(): Promise<void> {
    await mount();
    deliverInput?.({ dokumentnummer: 'NOR1' });
    deliver(emptyPayload());
    await connect();
    deliverContext?.({ displayMode: 'inline', availableDisplayModes: ['inline', 'fullscreen'] });
  }

  it('shows the toggle once the host offers the mode', async () => {
    await openWithFullscreen();

    expect(fullscreenToggle()).toBeDefined();
  });

  it('shows no toggle when the host never offered one', async () => {
    // The only feature detection there is: a host that does not list the mode
    // would answer the request with a control that leads nowhere.
    await mount();
    deliverInput?.({ dokumentnummer: 'NOR1' });
    deliver(emptyPayload());
    await connect();
    deliverContext?.({ theme: 'dark' });

    expect(fullscreenToggle()).toBeUndefined();
    expect(text()).toContain('Erster Abschnitt.');
  });

  it('requests fullscreen on click and takes the toggle away once granted', async () => {
    grantsMode('fullscreen');
    await openWithFullscreen();

    fullscreenToggle()?.click();
    await settle();

    expect(bridge.requestDisplayMode).toHaveBeenCalledTimes(1);
    expect(bridge.requestDisplayMode).toHaveBeenCalledWith('fullscreen');
    // The host renders its own way back out of fullscreen; a second control
    // for it would be a promise this widget cannot keep.
    expect(fullscreenToggle()).toBeUndefined();
    expect(text()).toContain('Erster Abschnitt.');
  });

  it('says so in German when the host declines silently', async () => {
    // A refusal is not an error: the host answers with the mode still in
    // effect, and nothing but the answer says the request went nowhere.
    grantsMode('inline');
    await openWithFullscreen();

    fullscreenToggle()?.click();
    await settle();

    expect(noticeTitle()).toBe(COPY.fullscreenRefused);
    expect(text()).toContain('Erster Abschnitt.');
    expect(fullscreenToggle()).toBeDefined();
  });

  it('ignores a second click while the first request is still open', async () => {
    // `requestDisplayMode` carries no deadline of its own — a silent host holds
    // it for the SDK's 60 seconds. Nothing on screen waits for it, and the
    // button stays usable rather than dead for a minute.
    const finish = answersModeWhenTold();
    await openWithFullscreen();

    fullscreenToggle()?.click();
    await settle();
    fullscreenToggle()?.click();
    await settle();

    expect(bridge.requestDisplayMode).toHaveBeenCalledTimes(1);
    expect(fullscreenToggle()?.disabled).toBe(false);

    await finish('fullscreen');

    expect(fullscreenToggle()).toBeUndefined();
  });

  it('honors a mode the host changed by itself', async () => {
    await openWithFullscreen();
    expect(fullscreenToggle()).toBeDefined();

    deliverContext?.({ displayMode: 'fullscreen' });
    expect(fullscreenToggle()).toBeUndefined();

    deliverContext?.({ displayMode: 'inline' });
    expect(fullscreenToggle()).toBeDefined();
  });

  it('takes the safe-area insets the host reports in fullscreen', async () => {
    await openWithFullscreen();

    deliverContext?.({
      displayMode: 'fullscreen',
      safeAreaInsets: { top: 44, right: 0, bottom: 34, left: 0 },
    });

    expect(view().style.getPropertyValue('--ris-inset-top')).toBe('44px');
    expect(view().style.getPropertyValue('--ris-inset-bottom')).toBe('34px');
  });
});

// =============================================================================
// A host that changes the geometry under the reader
// =============================================================================

describe('a geometry change while reading', () => {
  /** One section of the big document, as the chunk tool answers it. */
  function bigSection(offset: number): ToolPayload {
    return {
      structuredContent: bigChunk(offset),
      source: 'toolresult',
      text: '',
      isError: false,
    };
  }

  /** The big document, whose outline offsets are all line starts. */
  async function openBigDocument(): Promise<void> {
    answersWith(bigSection(0));

    await mount();
    deliverInput?.({ dokumentnummer: BIG_DOKUMENTNUMMER });
    deliver(emptyPayload());
    await connect();
  }

  function currentJumpLabel(): string | undefined {
    return (
      view().querySelector('.ris-outline-jump[aria-current="true"]')?.firstChild?.textContent ??
      undefined
    );
  }

  it('re-anchors the reading position by content offset', async () => {
    await openBigDocument();

    view().querySelectorAll<HTMLButtonElement>('.ris-outline-jump')[2].click();
    await settle();
    expect(currentJumpLabel()).toBe(BIG_OUTLINE[2].label);

    deliverContext?.({ containerDimensions: { height: 900, width: 1200 } });

    // The whole subtree is rebuilt against the new height, so where the pane
    // was scrolled to means nothing afterwards — the section the reader was on
    // is found again by its offset.
    expect(currentJumpLabel()).toBe(BIG_OUTLINE[2].label);
    expect(document.activeElement?.id).toBe(`ris-sec-${BIG_OUTLINE[2].offset}`);
  });

  it('re-anchors when the host switches the mode as well', async () => {
    await openBigDocument();

    view().querySelectorAll<HTMLButtonElement>('.ris-outline-jump')[2].click();
    await settle();

    deliverContext?.({ displayMode: 'fullscreen' });

    expect(currentJumpLabel()).toBe(BIG_OUTLINE[2].label);
  });

  it('lets a jump in flight win over the position it started from', async () => {
    await openBigDocument();

    // A reading position well inside the loaded text, so restoring it is a real
    // alternative to the jump and not a no-op.
    const jumps = view().querySelectorAll<HTMLButtonElement>('.ris-outline-jump');
    jumps[2].click();
    await settle();

    const finish = answersWhenTold();
    jumps[5].click();
    await settle();

    // The host re-lays the widget out while the section the reader asked for is
    // still being fetched. Restoring the old position here would consume the
    // anchor, and the section would arrive with nothing left to scroll to — a
    // reader who pressed an outline entry and watched the view stay put.
    deliverContext?.({ containerDimensions: { height: 900, width: 1200 } });
    await finish(bigSection(BIG_OUTLINE[5].offset));

    expect(currentJumpLabel()).toBe(BIG_OUTLINE[5].label);
    expect(document.activeElement?.id).toBe(`ris-sec-${BIG_OUTLINE[5].offset}`);
  });

  it('keeps the loading label and sentinel disarmed when the host resizes during a prefetch', async () => {
    await openBigDocument();

    const finish = answersWhenTold();
    await scrollToEnd();
    expect(loadingLabel()?.textContent).toBe(COPY.loadingMore);
    expect(liveObservers()).toHaveLength(0);

    // A host resize mid-flight rebuilds the pane, but must keep the in-flight
    // loading label attached and leave the sentinel disarmed until the call settles.
    deliverContext?.({ containerDimensions: { height: 900, width: 1200 } });

    expect(loadingLabel()?.textContent).toBe(COPY.loadingMore);
    expect(liveObservers()).toHaveLength(0);

    await finish(bigSection(25_000));

    expect(loadingLabel()).toBeNull();
    expect(liveObservers()).toHaveLength(1);
  });

  it('marks no rail entry while a shifted document reloads its opening section', async () => {
    await openBigDocument();

    // A reading position inside the loaded text, so the stale offset points past
    // more than one entry of any outline that replaces this one.
    view().querySelectorAll<HTMLButtonElement>('.ris-outline-jump')[2].click();
    await settle();
    expect(currentJumpLabel()).toBe(BIG_OUTLINE[2].label);

    // The section the reader jumps to measures differently from the document on
    // screen, so the viewer reloads the opening section for a fresh outline. That
    // reload is held open: the rail drawn in between must not mark an entry by an
    // offset measured against the outline it is replacing.
    const shifted = bigSection(BIG_OUTLINE[5].offset);
    // The section carries an outline in the new measure as well — the server
    // sends one with the opening section only, but the viewer must not depend on
    // that to keep a stale offset off the rail.
    shifted.structuredContent = {
      ...bigChunk(BIG_OUTLINE[5].offset),
      total_length: BIG_TOTAL + 4567,
      outline: BIG_OUTLINE.map((entry) => ({ ...entry, offset: entry.offset + 4567 })),
    };
    let release: (payload: ToolPayload) => void = () => undefined;
    (bridge.callTool as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(shifted)
      .mockReturnValueOnce(
        new Promise<ToolPayload>((resolve) => {
          release = resolve;
        }),
      );

    view().querySelectorAll<HTMLButtonElement>('.ris-outline-jump')[5].click();
    await settle();

    expect(calls().at(-1)).toEqual({
      name: 'ris_dokument_abschnitt',
      arguments: { dokumentnummer: BIG_DOKUMENTNUMMER, offset: 0 },
    });
    expect(currentJumpLabel()).toBeUndefined();

    release(bigSection(0));
    await settle();
  });

  // ---------------------------------------------------------------------------
  // A document that measures differently from the one on screen
  // ---------------------------------------------------------------------------

  /** How far the refetched text sits from the one on screen. */
  const SHIFT = 4567;
  /** The same document behind a longer metadata header: every offset moves by SHIFT. */
  const SHIFTED_TEXT = `${'x'.repeat(SHIFT - 1)}\n${[0, 25_000, 50_000, 75_000]
    .map((offset) => bigChunk(offset).text)
    .join('')}`;
  const SHIFTED_TOTAL = SHIFTED_TEXT.length;
  const SHIFTED_OUTLINE = BIG_OUTLINE.map((entry) => ({ ...entry, offset: entry.offset + SHIFT }));

  /** One section of the shifted document; the outline rides along at offset 0 only. */
  function shiftedSection(offset: number, outline = SHIFTED_OUTLINE): ToolPayload {
    const end = Math.min(offset + 25_000, SHIFTED_TOTAL);
    const chunk: DocumentChunk = {
      dokumentnummer: BIG_DOKUMENTNUMMER,
      text: SHIFTED_TEXT.slice(offset, end),
      total_length: SHIFTED_TOTAL,
      next_offset: end < SHIFTED_TOTAL ? end : null,
      ...(offset === 0 ? { outline } : {}),
    };
    return { structuredContent: chunk, source: 'toolresult', text: '', isError: false };
  }

  /** From here on the server answers every call from the shifted document. */
  function answersShifted(outline = SHIFTED_OUTLINE): void {
    (bridge.callTool as ReturnType<typeof vi.fn>).mockImplementation(
      async (call: { arguments: { offset: number } }) =>
        shiftedSection(call.arguments.offset, outline),
    );
  }

  function callOffsets(): number[] {
    return calls().map((call) => (call as { arguments: { offset: number } }).arguments.offset);
  }

  function jumps(): NodeListOf<HTMLButtonElement> {
    return view().querySelectorAll<HTMLButtonElement>('.ris-outline-jump');
  }

  it('marks no entry by a stale offset when the remembered heading is gone after a shift', async () => {
    await openBigDocument();

    jumps()[2].click();
    await settle();
    expect(currentJumpLabel()).toBe(BIG_OUTLINE[2].label);

    // The refetched document no longer carries the heading the reader was in,
    // so the label remembered across the shift finds nothing to relocate to.
    const renamed = SHIFTED_OUTLINE.map((entry, index) =>
      index === 2 ? { ...entry, label: 'Abschnitt 3 — Umbenannt' } : entry,
    );
    answersShifted(renamed);

    // A prefetch, not a click: the only position in play is the reading one.
    await scrollToEnd();
    await settle();

    expect(callOffsets()).toEqual([0, 25_000, 0]);
    // The old reading offset, 20000, read against the new outline, lands in the
    // entry before it — Abschnitt 2 at 14567 — which is a section the reader was
    // never in. Nothing, or the top of the document, is what the viewer knows.
    expect(currentJumpLabel()).not.toBe(BIG_OUTLINE[1].label);
    expect([undefined, BIG_OUTLINE[0].label]).toContain(currentJumpLabel());
  });

  it('announces a rail click once when its answer shifts the document', async () => {
    await openBigDocument();

    const region = document.getElementById('ris-loading-announcement') as HTMLElement;
    const writes: string[] = [];
    new MutationObserver(() => {
      if (region.textContent) writes.push(region.textContent);
    }).observe(region, { childList: true, characterData: true, subtree: true });

    answersShifted();
    jumps()[5].click();
    await settle();
    await settle();

    // The click, its shifted answer and the reload of the opening section that
    // answer forces: one load as far as the reader is concerned.
    expect(callOffsets()).toEqual([0, 50_000, 0]);
    expect(writes).toEqual(['Abschnitt wird geladen …']);
    expect(region.textContent).toBe('');
  });

  it('lands a rail click on the clicked heading when its answer shifts the document', async () => {
    await openBigDocument();

    jumps()[2].click();
    await settle();

    answersShifted();
    jumps()[5].click();
    await settle();
    await settle();

    // The click's own answer already holds the clicked heading in the new
    // measure (50000 + 4567 lies inside 50000…75000), so nothing past the
    // reload of the opening section needs fetching.
    expect(callOffsets().slice(0, 3)).toEqual([0, 50_000, 0]);
    expect(currentJumpLabel()).toBe(BIG_OUTLINE[5].label);
    expect(document.activeElement?.id).toBe(`ris-sec-${SHIFTED_OUTLINE[5].offset}`);
  });

  it('replays a queued rail click at its new offset when the load before it shifts the document', async () => {
    await openBigDocument();

    // A prefetch held open, so the click below is queued behind it.
    let release: (payload: ToolPayload) => void = () => undefined;
    (bridge.callTool as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      new Promise<ToolPayload>((resolve) => {
        release = resolve;
      }),
    );
    await scrollToEnd();
    expect(callOffsets()).toEqual([0, 25_000]);

    jumps()[7].click();
    await settle();
    expect(callOffsets()).toEqual([0, 25_000]);

    answersShifted();
    release(shiftedSection(25_000));
    await settle();
    await settle();
    await settle();

    // The prefetch's answer shifts the document; the opening section is
    // reloaded for the new outline, and only then is the queued click replayed —
    // at the clicked heading's offset in the new measure, not the old one.
    expect(callOffsets()).toEqual([0, 25_000, 0, SHIFTED_OUTLINE[7].offset]);
    expect(currentJumpLabel()).toBe(BIG_OUTLINE[7].label);
    expect(document.activeElement?.id).toBe(`ris-sec-${SHIFTED_OUTLINE[7].offset}`);
  });

  /**
   * From here on the server answers from the shifted document, holding the first
   * reload of the opening section open until the returned function is called.
   */
  function answersShiftedHoldingOpening(outline = SHIFTED_OUTLINE): () => Promise<void> {
    let release: () => void = () => undefined;
    const opening = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    (bridge.callTool as ReturnType<typeof vi.fn>).mockImplementation(
      async (call: { arguments: { offset: number } }) => {
        if (call.arguments.offset === 0 && !held) {
          held = true;
          await opening;
        }
        return shiftedSection(call.arguments.offset, outline);
      },
    );
    return async () => {
      release();
      await settle();
      await settle();
    };
  }

  it('drops the old reading offset when the host re-lays the widget out during a shifted reload', async () => {
    await openBigDocument();

    jumps()[2].click();
    await settle();
    expect(currentJumpLabel()).toBe(BIG_OUTLINE[2].label);

    // The heading the reader was in is gone from the refetched document, so the
    // label remembered across the shift will find nothing to relocate to.
    const renamed = SHIFTED_OUTLINE.map((entry, index) =>
      index === 2 ? { ...entry, label: 'Abschnitt 3 — Umbenannt' } : entry,
    );
    const releaseOpening = answersShiftedHoldingOpening(renamed);

    await scrollToEnd();
    await settle();
    expect(callOffsets()).toEqual([0, 25_000, 0]);

    // The host resizes the widget while the opening section is still reloading.
    // The reading position it asks the viewer to keep is 20000 — an offset in
    // the measure the shift just invalidated.
    deliverContext?.({ containerDimensions: { height: 900, width: 1200 } });

    await releaseOpening();

    // 20000 means nothing in the new measure: no section is fetched for it, no
    // section is focused at it, and the entry before it in the new outline —
    // Abschnitt 2 at 14567, a section the reader was never in — is not marked.
    expect(callOffsets()).toEqual([0, 25_000, 0]);
    expect(document.activeElement?.id).not.toBe('ris-sec-20000');
    expect(currentJumpLabel()).not.toBe(BIG_OUTLINE[1].label);
    expect([undefined, BIG_OUTLINE[0].label]).toContain(currentJumpLabel());
  });

  it('stores no old-measure offset without its heading while a shifted document reloads', async () => {
    const setWidgetState = vi.fn();
    hostHolding(null, { setWidgetState });
    await openBigDocument();

    jumps()[2].click();
    await settle();

    const releaseOpening = answersShiftedHoldingOpening();
    await scrollToEnd();
    await settle();
    expect(callOffsets()).toEqual([0, 25_000, 0]);

    // The conversation could be closed right now, before the reload settles: the
    // snapshot written at this moment is what a reopen restores.
    const stored = setWidgetState.mock.lastCall?.[0] as {
      privateContent: {
        risViewer: {
          payload: { totalLength: number; anchorOffset: number; anchorLabel: string | null };
        };
      };
    };
    const written = stored.privateContent.risViewer.payload;
    expect(written.totalLength).toBe(SHIFTED_TOTAL);
    // A length of the new document beside an offset of the old one, with no
    // heading to correct it: the reopen would load 20000 in the new measure and
    // land the reader in a section they were never in. Either the heading travels
    // with the offset, or the offset is the top of the document.
    expect(written).toMatchObject(
      written.anchorLabel === null ? { anchorOffset: 0 } : { anchorLabel: BIG_OUTLINE[2].label },
    );

    await releaseOpening();
  });

  it('marks the rail again after a restored section fails to load', async () => {
    hostHolding({
      dokumentnummer: BIG_DOKUMENTNUMMER,
      title: 'Datenschutzgesetz',
      totalLength: BIG_TOTAL,
      anchorOffset: BIG_OUTLINE[2].offset,
      anchorLabel: BIG_OUTLINE[2].label,
      outline: BIG_OUTLINE,
    });
    answersWith(nonsense());

    await mount();
    deliver(emptyPayload());
    await connect();

    expect(calls()).toEqual([
      {
        name: 'ris_dokument_abschnitt',
        arguments: { dokumentnummer: BIG_DOKUMENTNUMMER, offset: BIG_OUTLINE[2].offset },
      },
    ]);
    expect(noticeTitle()).toBe(COPY.invalidPayloadTitle);
    expect(railLabels()).toHaveLength(BIG_OUTLINE.length);

    // Any later render — here the host resizing the widget — draws the rail
    // again. The section the reader was in is known, so it is marked: a label
    // still waiting for a relocation that will never come must not keep the
    // rail blank for good.
    deliverContext?.({ containerDimensions: { height: 900, width: 1200 } });

    expect(currentJumpLabel()).toBe(BIG_OUTLINE[2].label);
  });
});

describe('a failed rail click (#133)', () => {
  async function openBigDocument(): Promise<void> {
    answersWith({
      structuredContent: bigChunk(0),
      source: 'toolresult',
      text: '',
      isError: false,
    });

    await mount();
    deliverInput?.({ dokumentnummer: BIG_DOKUMENTNUMMER });
    deliver(emptyPayload());
    await connect();
  }

  function jumps(): NodeListOf<HTMLButtonElement> {
    return view().querySelectorAll<HTMLButtonElement>('.ris-outline-jump');
  }

  function currentJumpLabel(): string | undefined {
    return (
      view().querySelector('.ris-outline-jump[aria-current="true"]')?.firstChild?.textContent ??
      undefined
    );
  }

  it('restores the saved scroll position when a rail click fails with a server error', async () => {
    await openBigDocument();

    const pane = document.querySelector<HTMLElement>('.ris-doc-text');
    expect(pane).not.toBeNull();
    if (!pane) return;
    pane.scrollTop = 420;

    (bridge.callTool as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      // Simulate Chromium clamping scrollTop to 0 when the skeleton replaces the text.
      pane.scrollTop = 0;
      return {
        isError: true,
        text: 'RIS-Dienst vorübergehend nicht erreichbar.',
        structuredContent: undefined,
      };
    });

    jumps()[7].click();
    await settle();

    const after = document.querySelector<HTMLElement>('.ris-doc-text');
    expect(after?.scrollTop).toBe(420);
    expect(noticeTitle()).toBe(COPY.documentErrorTitle);
  });

  it('restores the saved scroll position when a rail click fails at the transport', async () => {
    await openBigDocument();

    const pane = document.querySelector<HTMLElement>('.ris-doc-text');
    expect(pane).not.toBeNull();
    if (!pane) return;
    pane.scrollTop = 420;

    (bridge.callTool as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      pane.scrollTop = 0;
      throw new Error('session evicted');
    });

    jumps()[7].click();
    await settle();

    const after = document.querySelector<HTMLElement>('.ris-doc-text');
    expect(after?.scrollTop).toBe(420);
    expect(noticeTitle()).toBe(COPY.sessionExpired);
  });

  it('keeps the skeleton and sentinel disarmed across a mid-flight resize, then re-anchors by offset on error', async () => {
    await openBigDocument();

    // Move the reading position to a loaded section beyond offset 0.
    jumps()[2].click();
    await settle();
    expect(currentJumpLabel()).toBe(BIG_OUTLINE[2].label);

    let release: (payload: {
      isError: boolean;
      text: string;
      structuredContent: undefined;
    }) => void = () => undefined;
    (bridge.callTool as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    jumps()[7].click();
    // Host resizes while the section load is still in flight: the new pane keeps
    // the skeleton instead of flashing the old text back, and leaves the
    // sentinel disarmed until the call settles.
    deliverContext?.({ containerDimensions: { height: 900, width: 1200 } });

    expect(view().querySelector('.ris-skeleton-label')?.textContent).toBe(COPY.loadingSection);
    expect(liveObservers()).toHaveLength(0);

    release({
      isError: true,
      text: 'RIS-Dienst vorübergehend nicht erreichbar.',
      structuredContent: undefined,
    });
    await settle();

    expect(view().querySelector('.ris-skeleton-label')).toBeNull();
    expect(liveObservers()).toHaveLength(1);
    expect(document.activeElement?.id).toBe(`ris-sec-${BIG_OUTLINE[2].offset}`);
    expect(currentJumpLabel()).toBe(BIG_OUTLINE[2].label);
    expect(noticeTitle()).toBe(COPY.documentErrorTitle);
  });

  it('does not apply a stale pixel scroll after a mid-flight resize when anchor is 0', async () => {
    await openBigDocument();

    const pane = document.querySelector<HTMLElement>('.ris-doc-text');
    expect(pane).not.toBeNull();
    if (!pane) return;
    pane.scrollTop = 420;

    let release: (payload: {
      isError: boolean;
      text: string;
      structuredContent: undefined;
    }) => void = () => undefined;
    (bridge.callTool as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    jumps()[7].click();
    deliverContext?.({ containerDimensions: { height: 900, width: 1200 } });

    release({
      isError: true,
      text: 'RIS-Dienst vorübergehend nicht erreichbar.',
      structuredContent: undefined,
    });
    await settle();

    // After a geometry change the pre-resize pixel offset no longer applies;
    // with anchor 0 the pane renders at the top rather than jumping to a stale pixel.
    const after = document.querySelector<HTMLElement>('.ris-doc-text');
    expect(after?.scrollTop).toBe(0);
    expect(noticeTitle()).toBe(COPY.documentErrorTitle);
  });
});
