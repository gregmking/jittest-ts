// Bundles the built CLI (`packages/cli/dist/bin.js`) and every runtime dependency into one
// self-contained ES module for the composite GitHub Action (R18, F10): consumers then need only
// Node.js on the runner, with no pnpm install or TypeScript build at run time.
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cliPkg = JSON.parse(readFileSync(path.join(root, 'packages/cli/package.json'), 'utf8'));
const outfile = path.join(root, 'dist/action/jittest.mjs');
rmSync(path.dirname(outfile), { recursive: true, force: true });

await build({
  entryPoints: [path.join(root, 'packages/cli/dist/bin.js')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  legalComments: 'linked',
  external: ['typescript'],
  // TypeScript (CommonJS) needs `require` inside an ES module bundle.
  // TypeScript (CommonJS) needs `require`, `__filename`, and `__dirname` inside an ES module.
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
// TypeScript is kept external and vendored verbatim next to the bundle: its compiler host
// locates `lib.*.d.ts` relative to its own module file, and analysis must be byte-for-byte
// identical to an unbundled install.
const tsPkgDir = path.dirname(
  createRequire(path.join(root, 'packages/diff-context/package.json')).resolve(
    'typescript/package.json',
  ),
);
const vendored = path.join(path.dirname(outfile), 'node_modules', 'typescript');
rmSync(vendored, { recursive: true, force: true });
mkdirSync(vendored, { recursive: true });
for (const entry of ['package.json', 'LICENSE.txt', 'ThirdPartyNoticeText.txt', 'lib']) {
  cpSync(path.join(tsPkgDir, entry), path.join(vendored, entry), { recursive: true });
}
console.log(`Bundled jittest-ts ${cliPkg.version} -> ${path.relative(root, outfile)}`);
