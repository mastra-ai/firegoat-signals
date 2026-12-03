import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const host = createRequire(realpathSync(createRequire(import.meta.url).resolve('mastracode/package.json')));

/**
 * Loads a module of the Mastra Code installation the tests run against, in the ES build
 * Mastra Code itself loads, so that its classes are the ones `mastracode/plugin` hands out.
 */
export async function hostModule<T = any>(specifier: string): Promise<T> {
  return import(pathToFileURL(host.resolve(specifier).replace(/\.cjs$/, '.js')).href);
}

/** Loads a file of Mastra Code's SDK, which only declares ES module exports. */
export async function sdkModule<T = any>(path: string): Promise<T> {
  const root = dirname(host.resolve('@mastra/code-sdk/package.json'));
  return import(pathToFileURL(join(root, 'dist', `${path}.js`)).href);
}
