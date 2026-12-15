// @vitest-environment node
/**
 * GH-453: the board rendered a blank page from v2.2.0-beta.4 on. hubFlowFile.ts
 * imported one helper from the `@agenfk/core` barrel, so the board's bundle took
 * the whole barrel - verifyCapture.ts among it, whose `string_decoder` reads
 * `Buffer` and throws in a browser while the bundle loads.
 *
 * Everything the board and the hub UI pull from this repo's own packages must
 * bundle for a browser. Third-party packages are left external: this guards our
 * code reaching for Node, not what a dependency ships.
 */
import { describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBuiltin } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/** The Node builtins a browser bundle of `entry` would import, deduplicated. */
async function nodeBuiltinsReached(entry: string): Promise<string[]> {
  const result = await build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'browser',
    format: 'esm',
    logLevel: 'silent',
    // Resolve our workspace packages to their source, as the tests and the
    // board's build see them; every other bare import stays external.
    alias: {
      '@agenfk/core': path.join(ROOT, 'packages/core/src/index.ts'),
      '@agenfk/telemetry': path.join(ROOT, 'packages/telemetry/src/index.ts'),
      '@agenfk/flow-editor': path.join(ROOT, 'packages/flow-editor/src/index.ts'),
    },
    packages: 'external',
    loader: { '.css': 'empty', '.svg': 'empty', '.png': 'empty', '.woff2': 'empty' },
    jsx: 'automatic',
  });
  const imported = Object.values(result.metafile.outputs).flatMap(o => o.imports);
  return [...new Set(imported.filter(i => i.external && isBuiltin(i.path)).map(i => i.path))].sort();
}

describe('browser bundles (GH-453)', () => {
  it.each([
    'packages/flow-editor/src/index.ts',
    'packages/ui/src/main.tsx',
    'packages/hub-ui/src/main.tsx',
  ])('%s bundles for the browser without Node builtins', async entry => {
    expect(await nodeBuiltinsReached(entry)).toEqual([]);
  }, 60_000);
});
