// Bundles the built CLI (`packages/cli/dist/bin.js`) into a publishable `jittest-ts` npm package
// in `dist/npm/`. Everything except `typescript` is bundled so installing `jittest-ts` pulls only
// TypeScript (keeping compiler `lib.*.d.ts` resolution identical to an unbundled install).
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const rootPkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const cliPkg = JSON.parse(readFileSync(path.join(root, 'packages/cli/package.json'), 'utf8'));

const outDir = path.join(root, 'dist/npm');
const binOut = path.join(outDir, 'bin/jittest.mjs');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(path.dirname(binOut), { recursive: true });

await build({
  entryPoints: [path.join(root, 'packages/cli/dist/bin.js')],
  outfile: binOut,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  legalComments: 'linked',
  external: ['typescript'],
  banner: {
    js: [
      "import { createRequire as __jittestCreateRequire } from 'node:module';",
      "import { fileURLToPath as __jittestFileURLToPath } from 'node:url';",
      "import { dirname as __jittestDirname } from 'node:path';",
      'const require = __jittestCreateRequire(import.meta.url);',
      'const __filename = __jittestFileURLToPath(import.meta.url);',
      'const __dirname = __jittestDirname(__filename);',
    ].join(' '),
  },
  define: { __JITTEST_VERSION__: JSON.stringify(cliPkg.version) },
  logLevel: 'info',
});

// Ensure a clean single shebang at byte 0 for direct CLI execution via npx / npm bin.
const bundled = readFileSync(binOut, 'utf8');
const stripped = bundled.replace(/^#!\/usr\/bin\/env node\r?\n/, '');
writeFileSync(binOut, `#!/usr/bin/env node\n${stripped}`, 'utf8');
chmodSync(binOut, 0o755);

const npmPkg = {
  name: 'jittest-ts',
  version: cliPkg.version,
  description:
    'Just-in-Time Catching Test Generation for TypeScript and Vitest pull requests. Turns diffs into failing tests you can run.',
  type: 'module',
  license: 'MIT',
  author: 'Greg King',
  homepage: 'https://gregmking.github.io/jittest-ts/',
  bugs: {
    url: 'https://github.com/gregmking/jittest-ts/issues',
  },
  repository: {
    type: 'git',
    url: 'git+https://github.com/gregmking/jittest-ts.git',
  },
  publishConfig: {
    access: 'public',
  },
  bin: {
    'jittest-ts': './bin/jittest.mjs',
  },
  files: ['bin', 'README.md', 'LICENSE', 'SECURITY.md'],
  engines: {
    node: '>=22.0.0',
  },
  keywords: [
    'jittest',
    'testing',
    'vitest',
    'typescript',
    'pull-request',
    'code-review',
    'ai-code-review',
    'llm',
    'regression-testing',
    'github-actions',
  ],
  dependencies: {
    typescript: rootPkg.devDependencies.typescript,
  },
};

writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(npmPkg, null, 2)}\n`, 'utf8');
for (const doc of ['README.md', 'LICENSE', 'SECURITY.md']) {
  cpSync(path.join(root, doc), path.join(outDir, doc));
}

console.log(`Prepared npm package jittest-ts@${cliPkg.version} -> ${path.relative(root, outDir)}`);
