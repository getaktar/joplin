// Builds the plugin the way generator-joplin's webpack config does, with
// esbuild: dist/index.js (the plugin), dist/<extra script>.js (content
// scripts, CommonJS with `exports.default`), the other files in src/ copied
// over, then publish/<id>.jpl (a tar of dist/) and publish/<id>.json (the
// manifest with the archive's hash), which is what the Joplin plugin
// repository picks up from npm.
//
//   node scripts/dist.mjs          build
//   node scripts/dist.mjs --bump   raise the patch version in package.json and the manifest
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import esbuild from 'esbuild';
import * as tar from 'tar';

const root = join(import.meta.dirname, '..');
const src = join(root, 'src');
const dist = join(root, 'dist');
const publish = join(root, 'publish');
const manifestPath = join(src, 'manifest.json');
const packagePath = join(root, 'package.json');

const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));

if (process.argv.includes('--bump')) {
  const bump = (version) => version.replace(/\d+$/, (n) => String(Number(n) + 1));
  const pkg = readJSON(packagePath);
  const manifest = readJSON(manifestPath);
  pkg.version = bump(pkg.version);
  manifest.version = bump(manifest.version);
  writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, '\t'));
  console.log(pkg.version === manifest.version ? pkg.version : `Versions differ: package.json ${pkg.version}, manifest ${manifest.version}`);
  process.exit(0);
}

const manifest = readJSON(manifestPath);
const pkg = readJSON(packagePath);
if (!manifest.id) throw new Error('The manifest has no plugin ID');
if (manifest.version !== pkg.version) throw new Error(`package.json (${pkg.version}) and the manifest (${manifest.version}) have different versions`);
if (!pkg.name.replace(/^@[^/]+\//, '').startsWith('joplin-plugin-')) console.warn('To publish, the package name has to start with "joplin-plugin-".');
if (!pkg.keywords?.includes('joplin-plugin')) console.warn('To publish, the package keywords have to include "joplin-plugin".');

rmSync(dist, { recursive: true, force: true });
rmSync(publish, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
mkdirSync(publish, { recursive: true });

const common = {
  bundle: true,
  minify: true,
  target: 'es2022',
  legalComments: 'none',
  logLevel: 'warning',
  alias: { api: join(root, 'api', 'index.ts'), 'api/types': join(root, 'api', 'types.ts') },
};

// The plugin runs in a window of its own with Node's require.
await esbuild.build({ ...common, entryPoints: [join(src, 'index.ts')], outfile: join(dist, 'index.js'), platform: 'node', format: 'iife' });

// Content scripts are loaded as CommonJS: Joplin reads `exports.default`.
const { extraScripts = [] } = existsSync(join(root, 'plugin.config.json')) ? readJSON(join(root, 'plugin.config.json')) : {};
for (const script of extraScripts) {
  await esbuild.build({
    ...common,
    entryPoints: [join(src, script)],
    outfile: join(dist, script.replace(/\.tsx?$/, '.js')),
    platform: 'browser',
    format: 'iife',
    globalName: '__aktarContentScript',
    external: ['@codemirror/*', '@lezer/*'],
    footer: { js: 'exports.default = __aktarContentScript.default;' },
  });
}

// Everything else in src/ (the manifest, images) goes in as it is.
function copyAssets(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) copyAssets(path);
    else if (!/\.tsx?$/.test(entry) && entry !== '.DS_Store') cpSync(path, join(dist, relative(src, path)));
  }
}
copyAssets(src);

function files(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? files(path) : [relative(dist, path)];
  });
}

const jpl = join(publish, `${manifest.id}.jpl`);
tar.create({ strict: true, portable: true, file: jpl, cwd: dist, sync: true }, files(dist).sort());

let commit = '';
try {
  let branch = execSync('git rev-parse --abbrev-ref HEAD', { stdio: 'pipe', cwd: root }).toString().trim();
  if (branch === 'HEAD') branch = 'master';
  commit = `${branch}:${execSync('git rev-parse HEAD', { stdio: 'pipe', cwd: root }).toString().trim()}`;
} catch {
  // Not a git repository (yet): no commit in the info file.
}
const info = { ...manifest, _publish_hash: `sha256:${createHash('sha256').update(readFileSync(jpl)).digest('hex')}`, _publish_commit: commit };
writeFileSync(join(publish, `${manifest.id}.json`), JSON.stringify(info, null, '\t'));
console.log(`Built ${relative(root, jpl)} (${statSync(jpl).size} bytes)`);
