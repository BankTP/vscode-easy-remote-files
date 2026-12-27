import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

await build({
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  platform: 'node',
  target: 'node20',
  minify: true,
  legalComments: 'linked',
  external: ['vscode', 'cpu-features'],
  plugins: [{
    // ssh2 falls back to pure JS when its optional native binding is missing.
    name: 'skip-native',
    setup: (b) => b.onResolve({ filter: /\.node$/ }, (a) => ({ path: a.path, external: true })),
  }],
});

// Icons of the sidebar.
for (const file of ['codicon.css', 'codicon.ttf']) copyFileSync(`node_modules/@vscode/codicons/dist/${file}`, `dist/${file}`);

// The bundle contains these packages, whose licenses must ship with it.
const bundled = ['ssh2', 'asn1', 'safer-buffer', 'bcrypt-pbkdf', 'tweetnacl', 'ssh-config', 'basic-ftp', '@vscode/codicons'];
const notices = bundled.map((name) => `## ${name}\n\n${readFileSync(`node_modules/${name}/${name === 'basic-ftp' ? 'LICENSE.txt' : 'LICENSE'}`, 'utf8').trim()}\n`);
writeFileSync('dist/THIRD_PARTY_LICENSES.md', notices.join('\n'));
