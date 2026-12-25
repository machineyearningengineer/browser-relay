// The site recipes this build was made with (scripts/extension.mjs puts them
// in), and what a person must let the extension reach for one.
import type { SiteRecipe } from '../seam/v1/ts/types.js'

declare const RECIPES: SiteRecipe[]

/** The newest version of each site's. */
export const recipes = new Map<string, SiteRecipe>()
for (const r of typeof RECIPES === 'undefined' ? [] : RECIPES)
  if (r.version > (recipes.get(r.site)?.version ?? 0)) recipes.set(r.site, r)

/** Chrome's match patterns for one site. They name no port. */
export function reach(recipe: SiteRecipe): string[] {
  const hosts = new Set(
    recipe.origins.map((o) => `https://${new URL(o).hostname}/*`),
  )
  for (const c of recipe.cookies) {
    // A cookie that is not Secure also counts as one of http.
    hosts.add(`*://${c.host_only ? '' : '*.'}${c.domain}/*`)
    if (c.partition_key)
      hosts.add(`*://${new URL(c.partition_key.top_level_site).hostname}/*`)
  }
  return [...hosts].sort()
}
