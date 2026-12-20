/** Offline MCP benchmark. Use deterministic inputs and count actual fetches. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';

import { createRisStats, registerRisTools } from '../src/library.ts';
import { risScheduler } from '../src/ris-scheduler.ts';

// The fixture fetch below never opens a connection. Measure the caching and
// rendering work without spending two seconds between in-memory responses.
mock.method(risScheduler, 'run', (_signal, send) => send());

const body = readFileSync(
  new URL('../src/__tests__/fixtures/gf-dsg-excerpt.html', import.meta.url),
  'utf8',
);
const ids = Array.from({ length: 10 }, (_, i) => 'NOR1201903' + i);
const latency = 30;
const open = (dokumentnummer) => ({ name: 'ris_dokument', arguments: { dokumentnummer } });
const same = Array(10).fill(open(ids[0]));
const batch = { name: 'ris_dokumente', arguments: { dokumentnummern: ids } };

async function measure(
  inputs,
  { parallel = false, warm = false, validate = false, cpu = false } = {},
) {
  const stats = createRisStats();
  const server = new McpServer({ name: 'bench', version: '1' });
  registerRisTools(server, {
    stats,
    fetch: async (_url, init) => {
      if (!cpu) await delay(latency, undefined, { signal: init.signal });
      const headers = { 'Cache-Control': validate ? 'no-cache' : 'max-age=300', etag: '"fixture"' };
      if (new Headers(init.headers).get('if-none-match') === headers.etag)
        return new Response(null, { status: 304, headers });
      return new Response(body, { headers });
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'bench', version: '1' });
  try {
    await server.connect(b);
    await client.connect(a);
    await client.listTools();
    async function call(input) {
      const result = await client.callTool(input);
      assert(!result.isError);
      if (input.name === 'ris_dokumente') {
        assert.equal(result.structuredContent.documents.length, ids.length);
        assert(result.structuredContent.documents.every((d) => d.success));
      }
    }
    if (warm) await call(same[0]);
    Object.assign(stats, createRisStats());
    const start = performance.now();
    if (parallel) await Promise.all(inputs.map(call));
    else for (const input of inputs) await call(input);
    return { ms: performance.now() - start, ...stats };
  } finally {
    await client.close();
    await server.close();
  }
}

const cases = [
  ['10 distinct, serial', ids.map(open), {}, 10],
  ['10 distinct, batch', [batch], {}, 10],
  ['10 identical, concurrent', same, { parallel: true }, 1],
  ['10 reopens, fresh', same, { warm: true }, 0],
  ['10 reopens, ETag', same, { warm: true, validate: true }, 10],
  ['HTML + tool (cold, zero transport delay)', [same[0]], { cpu: true }, 1],
];
const rows = [];
for (const [scenario, inputs, opts, count] of cases) {
  await measure(inputs, opts);
  const runs = [];
  for (let i = 0; i < 5; i++) {
    const run = await measure(inputs, opts);
    assert.equal(run.upstreamRequests, count, scenario);
    runs.push(run);
  }
  const { ms, ...stats } = runs.sort((a, b) => a.ms - b.ms)[2];
  rows.push({ scenario, medianMs: Number(ms.toFixed(2)), ...stats });
}
console.log('Offline MCP, five runs, ' + latency + ' ms simulated fetch latency except CPU case');
console.table(rows);
