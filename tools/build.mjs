import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { beatAt, replay } from '../lib/reducer.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SOURCE_DIR = path.dirname(HERE);
const LIBRARIES = ['lib/reducer.js', 'lib/view.js', 'lib/controller.js'];
const PAGE_IMPORTS = new Set([
  './lib/reducer.js',
  './lib/view.js',
  './lib/controller.js',
]);
const REMOVE_BLOCK = /\/\* BUILD:REMOVE-START \*\/[\s\S]*?\/\* BUILD:REMOVE-END \*\//g;
const EXPORT_PREFIX = /^export (?=(const|function|class)\b)/gm;
const IMPORT_LINE = /^import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"];?\s*$/gm;

function occurrences(text, needle) {
  let count = 0;
  let offset = 0;
  while ((offset = text.indexOf(needle, offset)) !== -1) {
    count += 1;
    offset += needle.length;
  }
  return count;
}

function stripModuleImports(source, expectedSources = null, label = 'module') {
  const seen = [];
  const stripped = source.replace(IMPORT_LINE, (_line, modulePath) => {
    seen.push(modulePath);
    return '';
  });
  if (expectedSources) {
    assert.equal(seen.length, expectedSources.size,
      `${label}: expected exactly ${expectedSources.size} import lines`);
    assert.deepEqual(new Set(seen), expectedSources,
      `${label}: import sources changed`);
  }
  assert.doesNotMatch(stripped, /^\s*import\b/m,
    `${label}: an import statement was not stripped`);
  return stripped;
}

function structuralSource(source) {
  let result = '';
  let mode = 'code';
  let escaped = false;
  let regexClass = false;
  let previousCode = '';

  const regexCanStart = () => (
    previousCode === '' || '=([{,:;!?&|+-*%^~<>'.includes(previousCode)
  );
  const blank = (character) => (character === '\n' ? '\n' : ' ');

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];

    if (mode === 'line-comment') {
      result += blank(character);
      if (character === '\n') mode = 'code';
      continue;
    }
    if (mode === 'block-comment') {
      result += blank(character);
      if (character === '*' && next === '/') {
        result += ' ';
        index += 1;
        mode = 'code';
      }
      continue;
    }
    if (mode === 'single' || mode === 'double' || mode === 'template') {
      result += blank(character);
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (
        (mode === 'single' && character === "'")
        || (mode === 'double' && character === '"')
        || (mode === 'template' && character === '`')
      ) {
        mode = 'code';
      }
      continue;
    }
    if (mode === 'regex') {
      result += blank(character);
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '[') {
        regexClass = true;
      } else if (character === ']' && regexClass) {
        regexClass = false;
      } else if (character === '/' && !regexClass) {
        mode = 'code';
        previousCode = '/';
      }
      continue;
    }

    if (character === '/' && next === '/') {
      result += '  ';
      index += 1;
      mode = 'line-comment';
      continue;
    }
    if (character === '/' && next === '*') {
      result += '  ';
      index += 1;
      mode = 'block-comment';
      continue;
    }
    if (character === "'") {
      result += ' ';
      mode = 'single';
      continue;
    }
    if (character === '"') {
      result += ' ';
      mode = 'double';
      continue;
    }
    if (character === '`') {
      result += ' ';
      mode = 'template';
      continue;
    }
    if (character === '/' && regexCanStart()) {
      result += ' ';
      mode = 'regex';
      regexClass = false;
      continue;
    }

    result += character;
    if (!/\s/.test(character)) previousCode = character;
  }
  return result;
}

function declaratorNames(rest, label) {
  const names = [];
  let segment = '';
  let depth = 0;
  for (const character of rest) {
    if ('([{'.includes(character)) depth += 1;
    if (')]}'.includes(character)) depth -= 1;
    if (character === ',' && depth === 0) {
      names.push(segment);
      segment = '';
    } else {
      segment += character;
    }
  }
  names.push(segment);
  return names.filter((part) => part.trim() !== '').map((part) => {
    const binding = part.split('=', 1)[0].trim().replace(/;$/, '').trim();
    assert.match(binding, /^[A-Za-z_$][\w$]*$/,
      `${label}: unsupported top-level declaration binding ${binding}`);
    return binding;
  });
}

function topLevelNames(source, label) {
  const names = [];
  const structural = structuralSource(source);
  let braceDepth = 0;
  for (const line of structural.split('\n')) {
    if (braceDepth === 0) {
      const callable = /^\s*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/.exec(line);
      const classDeclaration = /^\s*class\s+([A-Za-z_$][\w$]*)\b/.exec(line);
      const variables = /^\s*(?:const|let|var)\s+(.+)$/.exec(line);
      if (callable) names.push(callable[1]);
      else if (classDeclaration) names.push(classDeclaration[1]);
      else if (variables) names.push(...declaratorNames(variables[1], label));
    }
    for (const character of line) {
      if (character === '{') braceDepth += 1;
      else if (character === '}') braceDepth -= 1;
      assert.ok(braceDepth >= 0, `${label}: unbalanced top-level braces`);
    }
  }
  assert.equal(braceDepth, 0, `${label}: unbalanced top-level braces`);
  return names;
}

function assertNoTopLevelCollisions(parts) {
  const owners = new Map();
  const collisions = [];
  for (const { label, source } of parts) {
    for (const name of topLevelNames(source, label)) {
      if (owners.has(name)) collisions.push(`${name} (${owners.get(name)}, ${label})`);
      else owners.set(name, label);
    }
  }
  assert.equal(collisions.length, 0,
    `top-level identifier collision(s): ${collisions.join(', ')}`);
}

function extractPageModule(html) {
  const matches = [...html.matchAll(/<script\s+type="module">([\s\S]*?)<\/script>/g)];
  assert.equal(matches.length, 1, 'source page must contain exactly one module script');
  return { full: matches[0][0], body: matches[0][1] };
}

function fillState(html, doc) {
  const placeholder = /<script\s+type="application\/json"\s+id="state-data">\s*<\/script>/g;
  const matches = [...html.matchAll(placeholder)];
  assert.equal(matches.length, 1, 'source page must contain one empty #state-data tag');
  const payload = JSON.stringify(doc).replaceAll('<', '\\u003c');
  return html.replace(placeholder,
    `<script type="application/json" id="state-data">${payload}</script>`);
}

function verifyDist(html, expectedDoc) {
  assert.doesNotMatch(html, /\bimport\s/, 'dist must contain zero import statements');
  assert.doesNotMatch(html, /\bfetch\s*\(/, 'dist must contain zero fetch() calls');
  assert.doesNotMatch(html, /BUILD:REMOVE-(?:START|END)/,
    'dist must contain no build-removal markers');

  const stateTags = [...html.matchAll(
    /<script\s+type="application\/json"\s+id="state-data">([\s\S]*?)<\/script>/g,
  )];
  assert.equal(stateTags.length, 1, 'dist must contain exactly one #state-data tag');
  assert.notEqual(stateTags[0][1].trim(), '', 'dist state payload must be filled');
  assert.deepEqual(JSON.parse(stateTags[0][1]), expectedDoc,
    'dist state payload must round-trip exactly');
}

export async function checkParity({
  sourceDir = DEFAULT_SOURCE_DIR,
  outDir = path.join(sourceDir, 'dist'),
} = {}) {
  const statePath = path.join(sourceDir, 'state.json');
  const outputPath = path.join(outDir, 'index.html');
  const [stateText, output] = await Promise.all([
    readFile(statePath, 'utf8'),
    readFile(outputPath, 'utf8'),
  ]);
  const stateTags = [...output.matchAll(
    /<script\s+type="application\/json"\s+id="state-data">([\s\S]*?)<\/script>/g,
  )];
  assert.equal(stateTags.length, 1, 'dist must contain exactly one #state-data tag');
  assert.notEqual(stateTags[0][1].trim(), '', 'dist state payload must be filled');
  assert.deepStrictEqual(
    JSON.parse(stateTags[0][1]),
    JSON.parse(stateText),
    'dist state payload must be identical to state.json',
  );
  return { outputPath, statePath };
}

export async function build({
  sourceDir = DEFAULT_SOURCE_DIR,
  outDir = path.join(sourceDir, 'dist'),
  unixMs = Date.now(),
} = {}) {
  const sourcePath = path.join(sourceDir, 'index.html');
  const statePath = path.join(sourceDir, 'state.json');
  const [pageSource, stateText, ...libraryTexts] = await Promise.all([
    readFile(sourcePath, 'utf8'),
    readFile(statePath, 'utf8'),
    ...LIBRARIES.map((name) => readFile(path.join(sourceDir, name), 'utf8')),
  ]);
  const doc = JSON.parse(stateText);
  const lastEventBeat = Array.isArray(doc.events) && doc.events.length > 0
    ? doc.events.at(-1)?.beat
    : 0;
  replay(doc, Number.isSafeInteger(lastEventBeat) && lastEventBeat >= 0 ? lastEventBeat : 0);
  const sealedBeat = beatAt(doc, unixMs);

  assert.equal(occurrences(pageSource, '/* BUILD:REMOVE-START */'), 1,
    'source page must contain one BUILD:REMOVE-START marker');
  assert.equal(occurrences(pageSource, '/* BUILD:REMOVE-END */'), 1,
    'source page must contain one BUILD:REMOVE-END marker');

  const { full: pageScript, body: rawPageBody } = extractPageModule(pageSource);
  const pageWithoutImports = stripModuleImports(rawPageBody, PAGE_IMPORTS, 'page module');
  const blockMatches = [...pageWithoutImports.matchAll(REMOVE_BLOCK)];
  assert.equal(blockMatches.length, 1, 'page module must contain one removable build block');
  const pageBody = pageWithoutImports.replace(REMOVE_BLOCK, '');

  const libraries = libraryTexts.map((text, index) => {
    const label = LIBRARIES[index];
    const withoutImports = stripModuleImports(text, null, label);
    const bundled = withoutImports.replace(EXPORT_PREFIX, '');
    assert.doesNotMatch(bundled, /^\s*export\b/m,
      `${label}: exports were not stripped cleanly`);
    return { label, source: bundled.trim() };
  });

  assertNoTopLevelCollisions([
    ...libraries,
    { label: 'page module', source: pageBody },
  ]);

  const bundle = [
    ...libraries.map(({ source }) => source),
    pageBody.trim(),
  ].join('\n\n');
  try {
    // Parse without executing. This catches lexical collisions and syntax
    // errors even when a declaration form falls outside the explicit scan.
    Function(`"use strict";\n${bundle}`);
  } catch (error) {
    assert.fail(`bundled module does not parse cleanly: ${error.message}`);
  }
  let output = fillState(pageSource, doc);
  output = output.replace(pageScript, `<script type="module">\n${bundle}\n</script>`);

  const oldChip = 'design mock · nothing is wired';
  assert.equal(occurrences(output, oldChip), 1, 'source mockchip copy changed');
  output = output.replace(oldChip, `portable snapshot · log sealed at beat ${sealedBeat}`);

  verifyDist(output, doc);
  await mkdir(outDir, { recursive: true });
  const outputPath = path.join(outDir, 'index.html');
  await writeFile(outputPath, output, 'utf8');
  const written = await readFile(outputPath, 'utf8');
  verifyDist(written, doc);
  return { outputPath, sealedBeat };
}

function parseArgs(argv) {
  let outDir;
  let parityOnly = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--out-dir' && argv[index + 1]) {
      outDir = path.resolve(argv[index + 1]);
      index += 1;
    } else if (argv[index] === '--check-parity' && !parityOnly) {
      parityOnly = true;
    } else {
      throw new Error(`unknown argument: ${argv[index]}`);
    }
  }
  return { outDir, parityOnly };
}

if (process.argv[1]
    && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { outDir, parityOnly } = parseArgs(process.argv.slice(2));
    const options = outDir ? { outDir } : undefined;
    const result = parityOnly ? await checkParity(options) : await build(options);
    process.stdout.write(`${result.outputPath}\n`);
  } catch (error) {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exitCode = 1;
  }
}
