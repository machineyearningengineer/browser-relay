// Builds the login sync extension: node scripts/extension.mjs [DEST] [--recipes DIR] [--grant]
// Chrome loads DEST (dist/login-sync) unpacked. Its permissions are those the
// recipes name, asked for site by site. --grant is for tests: it has them from
// the start, as no person is there to say yes.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))

export async function extension(dest, { recipes = join(root, 'recipes'), grant = false } = {}) {
  const { decodeBytes, checkRecipe } = await import(pathToFileURL(join(root, 'seam/v1/ts/decode.mjs')).href)
  const all = (existsSync(recipes) ? readdirSync(recipes) : [])
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => {
      const recipe = decodeBytes('SiteRecipe', readFileSync(join(recipes, f)))
      checkRecipe(recipe)
      return recipe
    })
  mkdirSync(dest, { recursive: true })
  const options = {
    absWorkingDir: root,
    bundle: true,
    format: 'esm',
    target: 'chrome137',
    // Readable: a person, and a store's review, can check what they load.
    minify: false,
    legalComments: 'inline',
    define: { RECIPES: JSON.stringify(all) },
    logLevel: 'warning',
  }
  await build({
    ...options,
    entryPoints: ['extension/worker.ts', 'extension/page.ts'],
    outdir: dest,
  })
  // The page's own rule for what a site needs, run here for the manifest.
  const { outputFiles } = await build({
    ...options,
    entryPoints: ['extension/recipes.ts'],
    platform: 'node',
    write: false,
  })
  const { recipes: newest, reach } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
  const hosts = [...new Set([...newest.values()].flatMap(reach))].sort()
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const manifest = {
    manifest_version: 3,
    name: 'Browser Relay login sync',
    description: 'Sends the logins you choose, encrypted, to the browser on your own Browser Relay host.',
    version,
    minimum_chrome_version: '137',
    incognito: 'not_allowed',
    background: { service_worker: 'worker.js', type: 'module' },
    action: { default_title: 'Browser Relay login sync' },
    options_ui: { page: 'page.html', open_in_tab: true },
    permissions: ['alarms', 'cookies', 'scripting', 'storage'],
    ...(hosts.length && { [grant ? 'host_permissions' : 'optional_host_permissions']: hosts }),
  }
  writeFileSync(join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  cpSync(join(root, 'extension/page.html'), join(dest, 'page.html'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const at = args.indexOf('--recipes')
  const recipes = at < 0 ? undefined : args.splice(at, 2)[1]
  const grant = args.includes('--grant')
  const [dest = join(root, 'dist/login-sync')] = args.filter((a) => a !== '--grant')
  await extension(dest, { recipes, grant })
}
