import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build, checkParity } from '../tools/build.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

function count(text, needle) {
  return text.split(needle).length - 1;
}

test('build emits one self-contained, verified snapshot', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'nphf-build-'));
  temporaryDirectories.push(temporaryRoot);
  const sourceDir = path.join(temporaryRoot, 'source');
  const outDir = path.join(temporaryRoot, 'out');
  await cp(ROOT, sourceDir, { recursive: true });

  const statePath = path.join(sourceDir, 'state.json');
  const originalDoc = JSON.parse(await readFile(statePath, 'utf8'));
  const doc = { ...originalDoc, breakoutProbe: '</script><aside>not markup</aside>' };
  await writeFile(statePath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

  const unixMs = Date.UTC(2026, 7, 27, 1, 15, 0);
  const { outputPath, sealedBeat } = await build({ sourceDir, outDir, unixMs });
  assert.deepEqual(
    await checkParity({ sourceDir, outDir }),
    { outputPath, statePath },
  );
  assert.equal(sealedBeat, 5);
  const output = await readFile(outputPath, 'utf8');

  assert.doesNotMatch(output, /\bimport\s/);
  assert.doesNotMatch(output, /\bfetch\s*\(/);
  assert.doesNotMatch(output, /BUILD:REMOVE-(?:START|END)/);
  assert.match(output, /portable snapshot · log sealed at beat 5/);
  assert.doesNotMatch(output, /design mock · nothing is wired/);
  assert.match(output, /\\u003c\/script>\\u003caside>/);

  const payloads = [...output.matchAll(
    /<script type="application\/json" id="state-data">([\s\S]*?)<\/script>/g,
  )];
  assert.equal(payloads.length, 1);
  assert.deepEqual(JSON.parse(payloads[0][1]), doc);
});

test('parity check rejects a dist payload that differs from state.json', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'nphf-parity-'));
  temporaryDirectories.push(temporaryRoot);
  const sourceDir = path.join(temporaryRoot, 'source');
  const outDir = path.join(temporaryRoot, 'out');
  await cp(ROOT, sourceDir, { recursive: true });
  await build({ sourceDir, outDir, unixMs: Date.UTC(2026, 7, 27) });

  const statePath = path.join(sourceDir, 'state.json');
  const doc = JSON.parse(await readFile(statePath, 'utf8'));
  await writeFile(statePath, `${JSON.stringify({ ...doc, season: doc.season + 1 }, null, 2)}\n`);

  await assert.rejects(
    checkParity({ sourceDir, outDir }),
    /dist state payload must be identical to state\.json/,
  );
});

test('source keeps one removable fetch block and no in-module instance data', async () => {
  const [source, stateText] = await Promise.all([
    readFile(path.join(ROOT, 'index.html'), 'utf8'),
    readFile(path.join(ROOT, 'state.json'), 'utf8'),
  ]);
  const doc = JSON.parse(stateText);
  assert.equal(count(source, '/* BUILD:REMOVE-START */'), 1);
  assert.equal(count(source, '/* BUILD:REMOVE-END */'), 1);
  assert.match(source, /design mock · nothing is wired/);

  const modules = [...source.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)];
  assert.equal(modules.length, 1);
  const body = modules[0][1];
  const handles = doc.events.filter((event) => event.t === 'enroll').map((event) => event.who);
  for (const handle of handles) assert.equal(body.includes(handle), false, handle);
  for (const identifier of ['HANDLES', 'EDGE_DEFS', 'UNCLAIMED']) {
    assert.equal(body.includes(identifier), false, identifier);
  }
});

test('build rejects an indented top-level collision before writing', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'nphf-collision-'));
  temporaryDirectories.push(temporaryRoot);
  const sourceDir = path.join(temporaryRoot, 'source');
  const outDir = path.join(temporaryRoot, 'out');
  await cp(ROOT, sourceDir, { recursive: true });
  const viewPath = path.join(sourceDir, 'lib/view.js');
  const viewSource = await readFile(viewPath, 'utf8');
  await writeFile(viewPath, `${viewSource}\n  function replay() {}\n`, 'utf8');

  await assert.rejects(
    build({ sourceDir, outDir, unixMs: Date.UTC(2026, 7, 27) }),
    /top-level identifier collision.*replay/,
  );
});

test('build rejects a semantic error in a future event before writing', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'nphf-semantic-seal-'));
  temporaryDirectories.push(temporaryRoot);
  const sourceDir = path.join(temporaryRoot, 'source');
  const outDir = path.join(temporaryRoot, 'out');
  await cp(ROOT, sourceDir, { recursive: true });

  const statePath = path.join(sourceDir, 'state.json');
  const doc = JSON.parse(await readFile(statePath, 'utf8'));
  const who = doc.events.find((event) => event.t === 'enroll').who;
  doc.events.push({ beat: 1_000, t: 'enroll', who, claimed: true });
  await writeFile(statePath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

  await assert.rejects(
    build({ sourceDir, outDir, unixMs: Date.UTC(2026, 7, 27) }),
    { code: 'DUPLICATE_ENROLL' },
  );
  await assert.rejects(readFile(path.join(outDir, 'index.html'), 'utf8'), { code: 'ENOENT' });
});
