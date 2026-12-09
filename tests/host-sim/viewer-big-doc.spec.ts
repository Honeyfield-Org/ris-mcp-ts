import { expect, test } from '@playwright/test';

import { VIEWER_HTML } from '../../src/generated/viewer-html.js';
import {
  BIG_DOKUMENTNUMMER,
  BIG_MOUNT_PROGRESS,
  BIG_MOUNT_TEXT,
  BIG_OUTLINE,
  BIG_SOURCE_URL,
  BIG_TOTAL,
  bigChunk,
} from '../../ui/__fixtures__/document-chunks.js';
import type { DocumentChunk } from '../../ui/viewer/viewmodel.js';

import { recordedToolCalls } from './helpers.js';
import { installHostSim } from './host-stub.js';

/**
 * The #95 scenario class: a document far over the 25k budget whose outline
 * travels only in the offset-0 section. Since #92 the viewer fetches that
 * section at mount, so the rail is on screen before anything is scrolled; the
 * mount run itself is still the truncated prefix it always was, and every
 * section past the first is still earned by scrolling and clicking, which only
 * this harness can do.
 */
const BIG_MOUNT_RESULT = {
  content: [{ type: 'text', text: BIG_MOUNT_TEXT }],
  structuredContent: {
    text: BIG_MOUNT_TEXT,
    total_length: BIG_TOTAL,
    dokumentnummer: BIG_DOKUMENTNUMMER,
    source_url: BIG_SOURCE_URL,
    // No outline: its JSON is over the mount budget for a document this size.
  },
};

/** Wraps a chunk the way the tool answers: text block plus structured payload. */
function sectionResult(section: DocumentChunk) {
  return {
    content: [{ type: 'text', text: section.text }],
    structuredContent: section,
  };
}

async function callOffsets(page: Parameters<typeof recordedToolCalls>[0]): Promise<number[]> {
  const calls = await recordedToolCalls(page);
  return calls.map((call) => (call.params as { arguments: { offset: number } }).arguments.offset);
}

test('mounting a big document fetches the first section eagerly: rail and canonical progress without scrolling', async ({
  page,
}) => {
  await page.goto('about:blank');
  await page.evaluate(installHostSim, {
    widgetHtml: VIEWER_HTML,
    mountResult: BIG_MOUNT_RESULT,
    // The delay is what makes the mount run assertable at all: without it the
    // eager answer lands before the first poll and the transient state below
    // could never be observed.
    callAnswers: [{ delayMs: 800, result: sectionResult(bigChunk(0)) }],
  });

  const widget = page.frameLocator('iframe');
  // While the eager answer is in flight the blind mount is still exactly what it
  // was before #92 — the truncated share, and no rail, because the outline
  // travels only in the offset-0 section. What changed is how long it lasts.
  await expect(widget.locator('.ris-doc-progress')).toHaveText(BIG_MOUNT_PROGRESS);
  await expect(widget.locator('.ris-outline')).toHaveCount(0);

  // Arrival, and not one scroll was needed for it: the rail is on screen and
  // the progress is the canonical first section's rather than the mount's.
  await expect(widget.locator('.ris-outline-jump')).toHaveCount(10);
  await expect(widget.locator('.ris-doc-progress')).toHaveText('25,0 % geladen');
  // The series continues, and the sentinel that continues it sits far below the
  // fold: eager means the first section, not a cascade through the document.
  await expect(widget.locator('.ris-doc-sentinel')).toHaveCount(1);

  expect(await callOffsets(page)).toEqual([0]);
  const [first] = await recordedToolCalls(page);
  const params = first?.params as { name: string; arguments: Record<string, unknown> };
  expect(params.name).toBe('ris_dokument_abschnitt');
  expect(params.arguments).toMatchObject({ dokumentnummer: BIG_DOKUMENTNUMMER, offset: 0 });
  await expect(widget.locator('.ris-notice-title')).toHaveCount(0);
});

test('scrolling to the end fetches the next section: progress grows past the eager first section', async ({
  page,
}) => {
  await page.goto('about:blank');
  await page.evaluate(installHostSim, {
    widgetHtml: VIEWER_HTML,
    mountResult: BIG_MOUNT_RESULT,
    // Offset 0 answers the eager mount call; offset 25000 is the one the scroll
    // earns, when the sentinel below the adopted first section enters the
    // prefetch margin.
    callAnswers: [
      { result: sectionResult(bigChunk(0)) },
      { result: sectionResult(bigChunk(25_000)) },
    ],
  });

  const widget = page.frameLocator('iframe');
  const textPane = widget.locator('.ris-doc-text');
  // The rail before the scroll, so what follows measures the scroll alone.
  await expect(widget.locator('.ris-outline-summary')).toHaveText('Gliederung');
  await expect(widget.locator('.ris-outline-jump')).toHaveCount(10);
  await expect(widget.locator('.ris-doc-progress')).toHaveText('25,0 % geladen');

  await textPane.evaluate((pane) => {
    pane.scrollTop = pane.scrollHeight;
  });

  // One scroll, one section: half the document held, one sentinel still waiting.
  await expect(widget.locator('.ris-doc-progress')).toHaveText('50,0 % geladen');
  await expect(widget.locator('.ris-doc-sentinel')).toHaveCount(1);

  // What the offset-0 call carries is spec 1's business; here only the second
  // offset is new, and that it was never computed but read off `next_offset`.
  expect(await callOffsets(page)).toEqual([0, 25_000]);
  await expect(widget.locator('.ris-notice-title')).toHaveCount(0);
});

test('the prefetch fires while the sentinel is still below the fold, with visible loading feedback', async ({
  page,
}) => {
  await page.goto('about:blank');
  await page.evaluate(installHostSim, {
    widgetHtml: VIEWER_HTML,
    mountResult: BIG_MOUNT_RESULT,
    // The eager mount call answers at once; the delay sits on the section the
    // scroll earns, because that call's in-flight window is the one this spec
    // measures.
    callAnswers: [
      { result: sectionResult(bigChunk(0)) },
      { delayMs: 1_200, result: sectionResult(bigChunk(25_000)) },
    ],
  });

  const widget = page.frameLocator('iframe');
  const textPane = widget.locator('.ris-doc-text');
  // Scoped to the text pane: the label belongs beside the text it is about, and
  // a bare class match would not say whether it ended up there.
  const loading = widget.locator('.ris-doc-text .ris-doc-loading');

  // The starting position — the eager section adopted, and its own label gone
  // again, so the one below can only belong to the scroll.
  await expect(widget.locator('.ris-outline-jump')).toHaveCount(10);
  await expect(widget.locator('.ris-doc-progress')).toHaveText('25,0 % geladen');
  await expect(loading).toHaveCount(0);

  // Stop 1200px short of the end of the loaded text, and measure where that
  // leaves the sentinel — layout is synchronous, so both numbers are read in
  // the same pass that scrolls.
  const geometry = await textPane.evaluate((pane) => {
    pane.scrollTop = pane.scrollHeight - pane.clientHeight - 1200;
    const sentinel = pane.querySelector('.ris-doc-sentinel');
    return {
      remaining: pane.scrollHeight - pane.clientHeight - pane.scrollTop,
      belowFold: sentinel
        ? Math.round(sentinel.getBoundingClientRect().top - pane.getBoundingClientRect().bottom)
        : null,
    };
  });
  // Measured rather than assumed. A pane too short to hold that gap would have
  // clamped the scroll to the end, and the call below would have fired for the
  // ordinary reason instead of for the margin — passing, and proving nothing.
  expect(geometry.remaining).toBe(1200);
  // And this is the claim itself: the sentinel is off screen, yet inside the
  // 2000px margin. Both bounds matter — above zero it would merely be visible,
  // past 2000 no margin would be needed to reach it.
  expect(geometry.belowFold).toBeGreaterThan(0);
  expect(geometry.belowFold).toBeLessThan(2000);

  // In flight: the reader is told a section is coming, and everything already
  // read is still on screen, because an append never blanks the pane.
  await expect(loading).toHaveText('Abschnitt lädt …');
  await expect(textPane).toContainText('Abschnitt 1 — Geltungsbereich');
  await expect(widget.locator('.ris-doc-sentinel')).toHaveCount(1);

  // Arrival takes the label away with it.
  await expect(widget.locator('.ris-doc-progress')).toHaveText('50,0 % geladen');
  await expect(loading).toHaveCount(0);

  expect(await callOffsets(page)).toEqual([0, 25_000]);
  await expect(widget.locator('.ris-notice-title')).toHaveCount(0);
});

test('a rail click jumps, fetching an unloaded target with visible loading feedback', async ({
  page,
}) => {
  await page.goto('about:blank');
  await page.evaluate(installHostSim, {
    widgetHtml: VIEWER_HTML,
    mountResult: BIG_MOUNT_RESULT,
    // The mount's own offset-0 call, the scroll's offset-25000 one, and the
    // delayed answer to the click this spec is actually about.
    callAnswers: [
      { result: sectionResult(bigChunk(0)) },
      { result: sectionResult(bigChunk(25_000)) },
      { delayMs: 1_200, result: sectionResult(bigChunk(70_000)) },
    ],
  });

  const widget = page.frameLocator('iframe');
  const textPane = widget.locator('.ris-doc-text');
  // Getting to the starting position of the click: the eager section plus one
  // scrolled-for section, so everything from offset 50000 on is still unloaded.
  // The rail is the gate rather than the text — the mount run carries the same
  // opening line, so waiting on that would let the scroll land on either side of
  // the eager adoption. Waiting for the outline pins it to the side after.
  await expect(widget.locator('.ris-outline-jump')).toHaveCount(10);
  await expect(textPane).toContainText('Abschnitt 1 — Geltungsbereich');
  await textPane.evaluate((pane) => {
    pane.scrollTop = pane.scrollHeight;
  });
  await expect(widget.locator('.ris-doc-progress')).toHaveText('50,0 % geladen');

  // Sections ≥ 50000 are unloaded: the click must fetch, and while the
  // delayed answer is in flight the reader sees the section skeleton.
  await widget.locator('.ris-outline-jump[data-offset="70000"]').click();
  await expect(widget.locator('.ris-skeleton-label')).toHaveText('Abschnitt wird geladen …');

  await expect(
    widget
      .getByRole('status', { name: '', exact: true })
      .filter({ hasText: 'Abschnitt wird geladen …' }),
  ).toHaveCount(1);

  // Arrival: the target section renders and the clicked entry is current.
  await expect(textPane).toContainText('Abschnitt 8 — Datensicherheit');
  await expect(widget.locator('.ris-outline-jump[data-offset="70000"]')).toHaveAttribute(
    'aria-current',
    'true',
  );
  // The adoption is non-contiguous: the hole between 50000 and 70000 stays
  // visible as a gap the reader can close by hand.
  await expect(widget.locator('.ris-doc-gap')).toHaveCount(1);

  // A loaded target jumps without a fetch.
  await widget.locator('.ris-outline-jump[data-offset="10000"]').click();
  await expect(widget.locator('.ris-outline-jump[data-offset="10000"]')).toHaveAttribute(
    'aria-current',
    'true',
  );

  expect(await callOffsets(page)).toEqual([0, 25_000, 70_000]);
  await expect(widget.locator('.ris-notice-title')).toHaveCount(0);
});

test('a rail click on a short closing section keeps that entry current once the scroll settles', async ({
  page,
}) => {
  // The opening section with a closing section of one short line appended, and
  // no further text: the pane cannot scroll that heading up to its top edge,
  // because there is not a screen of text left below it to scroll into.
  const opening = bigChunk(0);
  const closingOffset = opening.text.length + 1;
  const text = `${opening.text}\n## Schlussbestimmung\nText.`;
  const closing: DocumentChunk = {
    ...opening,
    text,
    total_length: text.length,
    next_offset: null,
    outline: [
      ...BIG_OUTLINE.filter((entry) => entry.offset < closingOffset),
      { level: 2, label: 'Schlussbestimmung', offset: closingOffset, span: 26 },
    ],
  };

  await page.goto('about:blank');
  await page.evaluate(installHostSim, {
    widgetHtml: VIEWER_HTML,
    mountResult: sectionResult(closing),
    // The eager offset-0 call answers with the same complete document.
    callAnswers: [{ result: sectionResult(closing) }],
  });

  const widget = page.frameLocator('iframe');
  const textPane = widget.locator('.ris-doc-text');
  const current = widget.locator('.ris-outline-jump[aria-current="true"]');

  await expect(widget.locator('.ris-outline-jump')).toHaveCount(4);
  await expect(widget.locator('.ris-doc-progress')).toHaveText('100,0 % geladen');
  expect(await callOffsets(page)).toEqual([0]);

  await widget.locator(`.ris-outline-jump[data-offset="${closingOffset}"]`).click();
  await expect(current).toHaveAttribute('data-offset', String(closingOffset));
  await expect(widget.locator(`#ris-sec-${closingOffset}`)).toBeFocused();

  // What makes the claim below say something: the jump really left the heading
  // below the top edge of the pane, where the scroll-driven anchor does not
  // count it as reached.
  const headingTop = await textPane.evaluate((pane, id) => {
    const heading = pane.querySelector(`#${id}`);
    return heading
      ? heading.getBoundingClientRect().top - pane.getBoundingClientRect().top
      : Number.NaN;
  }, `ris-sec-${closingOffset}`);
  expect(headingTop).toBeGreaterThan(1);

  // A fixed wait rather than a retrying assertion: the scroll the jump caused is
  // read back 500ms later (ANCHOR_DEBOUNCE_MS), and a retrying assertion passes
  // at once — before that timer has fired and could move the mark.
  await page.waitForTimeout(800);
  await expect(current).toHaveAttribute('data-offset', String(closingOffset));
  await expect(widget.locator(`#ris-sec-${closingOffset}`)).toBeFocused();
});

test('a rail click during a prefetch announces the section load once', async ({ page }) => {
  await page.goto('about:blank');
  await page.evaluate(installHostSim, {
    widgetHtml: VIEWER_HTML,
    mountResult: BIG_MOUNT_RESULT,
    // The eager offset-0 call, a scroll-driven prefetch slow enough to click
    // into on any machine, and the section the click asks for once that
    // prefetch has settled.
    callAnswers: [
      { result: sectionResult(bigChunk(0)) },
      { delayMs: 4_000, result: sectionResult(bigChunk(25_000)) },
      { delayMs: 1_000, result: sectionResult(bigChunk(70_000)) },
    ],
  });

  const widget = page.frameLocator('iframe');
  const textPane = widget.locator('.ris-doc-text');
  const announcement = widget.locator('#ris-loading-announcement');
  await expect(widget.locator('.ris-outline-jump')).toHaveCount(10);

  // Every non-empty text the live region ever carries, in order. A screen reader
  // speaks each write, so the count of writes is what the reader hears — the
  // region's text at any single moment cannot tell one announcement from two.
  await announcement.evaluate((region) => {
    const writes: string[] = [];
    Object.assign(window, { __announcements: writes });
    new MutationObserver(() => {
      const text = region.textContent;
      if (text) writes.push(text);
    }).observe(region, { childList: true, characterData: true, subtree: true });
  });

  await textPane.evaluate((pane) => {
    pane.scrollTop = pane.scrollHeight;
  });
  await expect(widget.locator('.ris-doc-loading')).toHaveText('Abschnitt lädt …');

  // Only what the click causes is measured. Whether the prefetch's own delayed
  // label has spoken by now depends on how long the steps above took — it is
  // the prefetch's announcement, legitimately, and not what this spec is about.
  // The recorder is reset from inside the click, in the capture phase ahead of
  // the widget's own handler: reset and click share one task, so the prefetch's
  // one-second timer cannot slip in between them however slow the machine.
  const target = widget.locator('.ris-outline-jump[data-offset="70000"]');
  await target.evaluate((button) => {
    button.ownerDocument.addEventListener(
      'click',
      () => {
        (window as unknown as { __announcements: string[] }).__announcements.length = 0;
      },
      { capture: true, once: true },
    );
  });

  // The click lands while the prefetch is in flight: it is queued, announced at
  // once, and fetched after the prefetch settles.
  await target.click();
  // The prefetch is held for 4s and the section behind it takes another second.
  await expect(widget.locator('#ris-sec-70000')).toBeAttached({ timeout: 10_000 });

  const writes = await announcement.evaluate(
    () => (window as unknown as { __announcements: string[] }).__announcements,
  );
  // One click, one announcement — not one for the queued click and a second for
  // the load that click becomes. Nor does the prefetch's delayed label speak
  // after the click: the queued jump supersedes it.
  expect(writes).toEqual(['Abschnitt wird geladen …']);
  await expect(announcement).toHaveText('');

  expect(await callOffsets(page)).toEqual([0, 25_000, 70_000]);
});

test('a rail click into an unloaded section keeps the current entry while the section loads', async ({
  page,
}) => {
  await page.goto('about:blank');
  await page.evaluate(installHostSim, {
    widgetHtml: VIEWER_HTML,
    mountResult: BIG_MOUNT_RESULT,
    // The eager offset-0 call, and a slow answer to the click this spec is
    // about — slow enough that the anchor debounce runs out while it is open.
    callAnswers: [
      { result: sectionResult(bigChunk(0)) },
      { delayMs: 2_500, result: sectionResult(bigChunk(70_000)) },
    ],
  });

  const widget = page.frameLocator('iframe');
  const current = widget.locator('.ris-outline-jump[aria-current="true"]');
  await expect(widget.locator('.ris-outline-jump')).toHaveCount(10);

  // A reading position that is not the first entry, so falling back to the top
  // of the loaded text would show as a change of mark.
  await widget.locator('.ris-outline-jump[data-offset="10000"]').click();
  await expect(current).toHaveAttribute('data-offset', '10000');

  // The click into an unloaded section swaps the text for a skeleton, which
  // clamps the pane's scroll — a scroll nobody made by reading.
  await widget.locator('.ris-outline-jump[data-offset="70000"]').click();
  await expect(widget.locator('.ris-skeleton-label')).toHaveText('Abschnitt wird geladen …');

  // A fixed wait rather than a retrying assertion: that scroll is read back
  // 500ms later (ANCHOR_DEBOUNCE_MS), and a retrying assertion would pass before
  // the timer could move the mark. The answer is still 2.5s away.
  await page.waitForTimeout(800);
  await expect(widget.locator('.ris-skeleton-label')).toHaveCount(1);
  // Read once, not retried: a retrying assertion would wait out the answer and
  // pass on the mark the arrival sets.
  expect(
    await current.evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.offset)),
  ).toEqual(['10000']);

  // Arrival: the clicked entry becomes current.
  await expect(widget.locator('#ris-sec-70000')).toBeAttached();
  await expect(current).toHaveAttribute('data-offset', '70000');

  expect(await callOffsets(page)).toEqual([0, 70_000]);
});

test('scrolling back above the first heading after a shift marks no entry further down', async ({
  page,
}) => {
  // The same document behind a metadata header 4567 characters longer: every
  // offset moves by that much, and the opening section now starts with text
  // that sits above the first heading.
  const shift = 4_567;
  const shiftedText = `${'x'.repeat(shift - 1)}\n${[0, 25_000, 50_000, 75_000]
    .map((offset) => bigChunk(offset).text)
    .join('')}`;
  const shiftedOutline = BIG_OUTLINE.map((entry) => ({ ...entry, offset: entry.offset + shift }));
  const shiftedSection = (offset: number): DocumentChunk => {
    const end = Math.min(offset + 25_000, shiftedText.length);
    return {
      dokumentnummer: BIG_DOKUMENTNUMMER,
      text: shiftedText.slice(offset, end),
      total_length: shiftedText.length,
      next_offset: end < shiftedText.length ? end : null,
      ...(offset === 0 ? { outline: shiftedOutline } : {}),
    };
  };

  await page.goto('about:blank');
  await page.evaluate(installHostSim, {
    widgetHtml: VIEWER_HTML,
    mountResult: BIG_MOUNT_RESULT,
    // The eager offset-0 call; the click's answer, which measures differently
    // from the document on screen; and the opening section reloaded for the
    // outline in the new measure. The clicked heading lands inside the click's
    // own answer, so nothing further is fetched.
    callAnswers: [
      { result: sectionResult(bigChunk(0)) },
      { result: sectionResult(shiftedSection(50_000)) },
      { result: sectionResult(shiftedSection(0)) },
    ],
  });

  const widget = page.frameLocator('iframe');
  const textPane = widget.locator('.ris-doc-text');
  const current = widget.locator('.ris-outline-jump[aria-current="true"]');
  await expect(widget.locator('.ris-outline-jump')).toHaveCount(10);

  await widget.locator('.ris-outline-jump[data-offset="50000"]').click();
  // Arrival in the new measure: the clicked heading, relocated by its label.
  await expect(current).toHaveAttribute('data-offset', String(50_000 + shift));
  expect(await callOffsets(page)).toEqual([0, 50_000, 0]);

  // Back to the very top, above the first heading — the metadata the shift put
  // in front of it. The sections now on screen arrived click first, opening
  // section second, so "the first loaded section" is not the top of the text.
  await textPane.evaluate((pane) => {
    pane.scrollTop = 0;
  });

  // A fixed wait rather than a retrying assertion: the scroll is read back 500ms
  // later (ANCHOR_DEBOUNCE_MS), and a retrying assertion could pass before that.
  await page.waitForTimeout(800);
  // Nothing above the first heading belongs to a section: no entry is current —
  // least of all one five sections down.
  expect(
    await current.evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.offset)),
  ).toEqual([]);
});

test('a failed rail click restores the reading scroll position on a server error (issue #133)', async ({
  page,
}) => {
  await page.goto('about:blank');
  await page.evaluate(installHostSim, {
    widgetHtml: VIEWER_HTML,
    mountResult: BIG_MOUNT_RESULT,
    // The eager offset-0 call, followed by a server error for the clicked
    // unloaded section.
    callAnswers: [
      { result: sectionResult(bigChunk(0)) },
      {
        result: {
          isError: true,
          content: [{ type: 'text', text: 'RIS-Dienst vorübergehend nicht erreichbar.' }],
        },
      },
    ],
  });

  const widget = page.frameLocator('iframe');
  const textPane = widget.locator('.ris-doc-text');
  await expect(widget.locator('.ris-outline-jump')).toHaveCount(10);

  // Scroll deep into the first loaded section, but stay short of the prefetch
  // margin so no automatic section call fires before the click.
  const beforeScrollTop = await textPane.evaluate((pane) => {
    const target = Math.min(600, Math.floor((pane.scrollHeight - pane.clientHeight) / 3));
    pane.scrollTop = target;
    return pane.scrollTop;
  });
  expect(beforeScrollTop).toBeGreaterThan(0);

  // Click an unloaded outline entry: the pane swaps to a skeleton (collapsing
  // scrollTop to 0), the server answers with an error, and the pane re-renders.
  await widget.locator('.ris-outline-jump[data-offset="70000"]').click();

  await expect(widget.locator('#ris-status .ris-notice-title')).toHaveText(
    'Das Dokument konnte nicht geladen werden.',
  );
  await expect(widget.locator('#ris-status .ris-notice-detail')).toHaveText(
    'RIS-Dienst vorübergehend nicht erreichbar.',
  );

  // The reading position survived the failed jump instead of snapping to 0.
  const afterScrollTop = await textPane.evaluate((pane) => pane.scrollTop);
  expect(afterScrollTop).toBe(beforeScrollTop);
  expect(await callOffsets(page)).toEqual([0, 70_000]);
});

test('a failed rail click restores the reading scroll position on a transport error (issue #133)', async ({
  page,
}) => {
  await page.goto('about:blank');
  await page.evaluate(installHostSim, {
    widgetHtml: VIEWER_HTML,
    mountResult: BIG_MOUNT_RESULT,
    callAnswers: [{ result: sectionResult(bigChunk(0)) }, { rpcError: 'session evicted' }],
  });

  const widget = page.frameLocator('iframe');
  const textPane = widget.locator('.ris-doc-text');
  await expect(widget.locator('.ris-outline-jump')).toHaveCount(10);

  const beforeScrollTop = await textPane.evaluate((pane) => {
    const target = Math.min(600, Math.floor((pane.scrollHeight - pane.clientHeight) / 3));
    pane.scrollTop = target;
    return pane.scrollTop;
  });
  expect(beforeScrollTop).toBeGreaterThan(0);

  await widget.locator('.ris-outline-jump[data-offset="70000"]').click();

  await expect(widget.locator('#ris-status .ris-notice-title')).toHaveText(
    'Verbindung abgelaufen — Dokument im Chat erneut anfordern.',
  );

  const afterScrollTop = await textPane.evaluate((pane) => pane.scrollTop);
  expect(afterScrollTop).toBe(beforeScrollTop);
  expect(await callOffsets(page)).toEqual([0, 70_000]);
});

test('a host resize while a rail click is in flight keeps the skeleton and preserves the reading anchor on error (issue #133)', async ({
  page,
}) => {
  await page.goto('about:blank');
  await page.evaluate(installHostSim, {
    widgetHtml: VIEWER_HTML,
    mountResult: BIG_MOUNT_RESULT,
    // Slow error so a host resize and the 500ms scroll-debounce window both
    // land while the clicked section is still in flight.
    callAnswers: [
      { result: sectionResult(bigChunk(0)) },
      {
        delayMs: 1_500,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'RIS-Dienst vorübergehend nicht erreichbar.' }],
        },
      },
    ],
  });

  const widget = page.frameLocator('iframe');
  const current = widget.locator('.ris-outline-jump[aria-current="true"]');
  await expect(widget.locator('.ris-outline-jump')).toHaveCount(10);

  // Move to a loaded section past offset 0 so any reset to 0 shows up clearly.
  await widget.locator('.ris-outline-jump[data-offset="10000"]').click();
  await expect(current).toHaveAttribute('data-offset', '10000');

  // Click an unloaded entry: skeleton replaces the pane and clamps scrollTop to 0.
  await widget.locator('.ris-outline-jump[data-offset="70000"]').click();
  await expect(widget.locator('.ris-skeleton-label')).toHaveText('Abschnitt wird geladen …');

  // Host resizes while the call is still in flight, inside the 500ms scroll
  // debounce window from the skeleton swap.
  await page.evaluate(() => {
    (
      window as unknown as {
        __hostSim: { pushHostContext: (patch: Record<string, unknown>) => void };
      }
    ).__hostSim.pushHostContext({ containerDimensions: { height: 900, width: 1200 } });
  });

  // Wait past ANCHOR_DEBOUNCE_MS (500ms) while the call is still open: the
  // skeleton must survive the resize rather than flashing the old text back at
  // scrollTop 0, so `visibleAnchor()` sees no sections and the rail mark stays
  // on 10000 instead of falling back to offset 0.
  await page.waitForTimeout(700);
  await expect(widget.locator('.ris-skeleton-label')).toHaveText('Abschnitt wird geladen …');
  expect(
    await current.evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.offset)),
  ).toEqual(['10000']);

  // Error settles: the viewer restores the document at the remembered section
  // by content offset and shows the notice underneath.
  await expect(widget.locator('#ris-status .ris-notice-title')).toHaveText(
    'Das Dokument konnte nicht geladen werden.',
  );
  await expect(widget.locator('.ris-skeleton-label')).toHaveCount(0);
  await expect(current).toHaveAttribute('data-offset', '10000');
  await expect(widget.locator('#ris-sec-10000')).toBeFocused();
  expect(await callOffsets(page)).toEqual([0, 70_000]);
});
