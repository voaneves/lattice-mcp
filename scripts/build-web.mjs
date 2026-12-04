import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const srcWeb = path.join(root, 'src', 'web');
const outWeb = path.join(root, 'dist', 'web');

fs.mkdirSync(outWeb, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(srcWeb, 'app.ts')],
  bundle: true,
  minify: true,
  sourcemap: true,
  format: 'esm',
  target: ['es2022'],
  outfile: path.join(outWeb, 'app.js'),
});

fs.copyFileSync(path.join(srcWeb, 'index.html'), path.join(outWeb, 'index.html'));
fs.copyFileSync(path.join(srcWeb, 'styles.css'), path.join(outWeb, 'styles.css'));

console.log('Built LatticeMCP web dashboard -> dist/web');
