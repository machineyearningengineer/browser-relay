# Package hooks

`scripts/package.sh DEST` runs each `*.sh` file here in name order, from the checkout root, as
`sh HOOK DEST`, after it has copied the runtime and installed production
dependencies. A hook adds files to the package, for example a helper binary or
a policy file. Plain runtime files belong in `scripts/package/files` instead. Add the files a hook copies to the install check in
`scripts/install.sh` when the runtime cannot start without them.

Name hooks with a two-digit prefix and the lane or feature, such as
`20-captcha.sh`. A hook must not download anything without checking a pinned
checksum, and must fail with a non-zero status rather than skip work.
