import { describe, expect, it } from 'vitest';
import { rebaseRelativeImports } from './ground-truth.js';

describe('rebaseRelativeImports', () => {
  it('re-points relative specifiers from the original test folder to the ephemeral folder', () => {
    const code = [
      "import { timing } from '.'",
      "import { Hono } from '../../hono'",
      "import './setup'",
      "export * from './helpers/'",
      'const m = await import("./lazy.js")',
      "vi.mock('../../utils/logger', () => ({}))",
      "const real = await vi.importActual('./timing')",
      "const r = require('../shared')",
      "import { describe } from 'vitest'",
      "import pkg from '@scope/pkg'",
    ].join('\n');
    const out = rebaseRelativeImports(
      code,
      'src/middleware/timing/index.test.ts',
      '__ephemeral_catch__',
    ).split('\n');
    expect(out).toEqual([
      "import { timing } from '../src/middleware/timing'",
      "import { Hono } from '../src/hono'",
      "import '../src/middleware/timing/setup'",
      "export * from '../src/middleware/timing/helpers/'",
      'const m = await import("../src/middleware/timing/lazy.js")',
      "vi.mock('../src/utils/logger', () => ({}))",
      "const real = await vi.importActual('../src/middleware/timing/timing')",
      "const r = require('../src/middleware/shared')",
      "import { describe } from 'vitest'",
      "import pkg from '@scope/pkg'",
    ]);
  });

  it('handles tests inside a workspace package', () => {
    expect(
      rebaseRelativeImports(
        "import { a } from '../src/a'",
        'packages/x/test/a.test.ts',
        'packages/x/__ephemeral_catch__',
      ),
    ).toBe("import { a } from '../src/a'");
  });
});
