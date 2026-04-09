import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { BrainEngine } from '../src/core/engine.ts';
import { runImport } from '../src/commands/import.ts';

const TMP = join(import.meta.dir, '.tmp-import-command-test');

function mockEngine(overrides: Partial<Record<string, any>> = {}): BrainEngine {
  const calls: { method: string; args: any[] }[] = [];
  const track = (method: string) => (...args: any[]) => {
    calls.push({ method, args });
    if (overrides[method]) return overrides[method](...args);
    return Promise.resolve(null);
  };

  const engine = new Proxy({} as any, {
    get(_, prop: string) {
      if (prop === '_calls') return calls;
      if (prop === 'getTags') return overrides.getTags || (() => Promise.resolve([]));
      if (prop === 'getPage') return overrides.getPage || (() => Promise.resolve(null));
      if (prop === 'transaction') return async (fn: (tx: BrainEngine) => Promise<any>) => fn(engine);
      return track(prop);
    },
  });

  return engine;
}

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe('runImport filename normalization', () => {
  test('renames non-canonical filenames before import when requested', async () => {
    const srcDir = join(TMP, 'Clippings');
    mkdirSync(srcDir, { recursive: true });

    const oldPath = join(srcDir, 'gstackARCHITECTURE.md at main.md');
    writeFileSync(oldPath, `---
type: concept
title: Gstack Architecture
---

Imported after normalization.
`);

    const engine = mockEngine();
    await runImport(engine, [TMP, '--normalize-filenames', '--no-embed']);

    const newPath = join(TMP, 'clippings', 'gstackarchitecture-md-at-main.md');
    expect(existsSync(oldPath)).toBe(false);
    expect(existsSync(newPath)).toBe(true);

    const calls = (engine as any)._calls;
    const putCall = calls.find((c: any) => c.method === 'putPage');
    expect(putCall).toBeTruthy();
    expect(putCall.args[0]).toBe('clippings/gstackarchitecture-md-at-main');
  });
});
