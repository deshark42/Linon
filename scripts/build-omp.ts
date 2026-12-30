import { lstatSync } from 'node:fs'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import adapter from '../packages/omp/package.json' with { type: 'json' }

const root = resolve(import.meta.dirname, '..')
const adapterDir = resolve(root, 'packages/omp')
const distDir = resolve(root, 'dist')
const outDir = resolve(distDir, 'omp')
const bundleDir = resolve(outDir, 'dist')

const { name, version, description, license, type, main } = adapter

const distribution = {
  name,
  version,
  description,
  keywords: ['omp', 'plugin', 'context', 'compression', 'agent'],
  license,
  type,
  main: './dist/index.js',
  omp: {
    extensions: ['./dist/index.js'],
  },
  repository: {
    type: 'git',
    url: 'git+https://github.com/deshark42/Linon.git',
  },
  homepage: 'https://github.com/deshark42/Linon#readme',
  bugs: {
    url: 'https://github.com/deshark42/Linon/issues',
  },
}

// Keep output independent of the caller's cwd.
process.chdir(root)

// Replace only the managed artifact directory; never follow a symlinked
// parent that could point outside this repository.
for (const path of [distDir, outDir]) {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`refusing to build through symlink: ${path}`)
  }
}
await rm(outDir, { recursive: true, force: true })
await mkdir(bundleDir, { recursive: true })

await Bun.build({
  entrypoints: [resolve(adapterDir, main)],
  outdir: bundleDir,
  naming: 'index.js',
  target: 'bun',
  format: 'esm',
  external: ['@oh-my-pi/*', 'bun', 'bun:*', 'node:*'],
})

await writeFile(
  resolve(outDir, 'package.json'),
  `${JSON.stringify(distribution, null, 2)}\n`,
)
await copyFile(resolve(root, 'README.md'), resolve(outDir, 'README.md'))
await copyFile(resolve(root, 'LICENSE'), resolve(outDir, 'LICENSE'))
