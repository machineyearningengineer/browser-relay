# Site recipes

Login sync moves a login only for a site with a recipe here: one JSON file per site and version, a `SiteRecipe` of [`seam/v1`](../seam/v1/seam.schema.json). It names the exact cookies, localStorage keys, IndexedDB records and OPFS files that hold the login, the origins they belong to, and how to tell whether the site is signed in. Everything else stays where it is.

None ships yet. Each needs a check with a real account on that site first ([live checks](../docs/LIVE-CHECKS.md#a-site-for-login-sync)).

- Name the least that signs a browser in.
- Never name a device-bound (DBSC) cookie, a passkey or a refresh token the site rotates. Those logins stay with live sign-in.
- `logged_in` must be a page on the site's own origins that answers differently when signed out, without a redirect to another site if there is a choice: the extension cannot read where another site's redirect went.
- A change to what is named is a new `version` in a new file. Keep the old file while a host may still hold a login it moved, so that login can be deleted.
- `node scripts/extension.mjs` rebuilds the extension with these recipes and refuses one that is not valid. The host reads the same files at its start.
