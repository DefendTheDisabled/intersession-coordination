# Vendored code

`node_modules/fuzzysort/` is fuzzysort 3.1.0, the version acf-opencode pins, so the coordination console's job
filter applies the default matching and ranking rules of acf-opencode's selection dialog. It is ISC's only vendored
third-party dependency, and nothing installs it: ISC is installed by clone and needs no dependency install.

**Byte-exact; do not edit; replace whole to update.** Replace all four files together from the published package,
update the digests in this file's table (See: [Source](#source)) and in `tests/tui/vendor.test.ts`, and update `THIRD_PARTY_NOTICES` at the repository root.

## Why the copy sits under a `node_modules` path

acf-opencode's terminal interface loads a plugin's files outside `node_modules` through its Solid transform, as ES
modules. fuzzysort 3.1.0 is a CommonJS (UMD) file, so loaded that way it fails with "Missing 'default' export". A
folder `package.json` with `"type": "commonjs"` and a `.cjs` name both fail the same way under that transform, though
plain Bun accepts both. Under a `node_modules` path the transform skips the file and Bun loads it as CommonJS. The console's
adapter, `src/tui/core/fuzzysort.ts`, imports it by relative path, never by package name, so no other copy can be
resolved.

## Source

- Package: npm `fuzzysort@3.1.0`, <https://registry.npmjs.org/fuzzysort/-/fuzzysort-3.1.0.tgz>
- Tarball integrity: `sha512-sR9BNCjBg6LNgwvxlBd0sBABvQitkLzoVY9MYYROQVX/FvfJ4Mai9LsGhDgd8qYdds0bY77VzYd5iuB+v5rwQQ==`
- Source commit (gitHead): `97a6c74ab4f1625de19ba2252a61969a629001bd`, <https://github.com/farzher/fuzzysort>
- Licence: MIT, Copyright (c) 2018 Stephen Kamenar; the `LICENSE` file beside it, also copied into
  `THIRD_PARTY_NOTICES`. `fuzzysort.js` itself carries no licence text; nothing is added to it.

Four of the tarball's six files are kept, each unchanged (`fuzzysort.min.js` and `README.md` are not):

| File | Bytes | SHA-256 |
|---|---|---|
| `fuzzysort.js` | 27,921 | `4e5aab04118211060ff3619cdc41b95d7ee3025fed8ecaee4b0ae0fd1372d821` |
| `index.d.ts` | 2,662 | `b056c32ce23232bca5c444eb08bcab35335c9a8a1c9352629d6a102dc4546180` |
| `LICENSE` | 1,093 | `626c3f57d6c312eb777f144bf8e255ece53a9bd081daf75fb12584584f75791c` |
| `package.json` | 774 | `bf40b7bf4b6e59ca1b113ccaf87f3724527e7fc1ab683c6b713ca0e189eaf633` |

The header comment in `fuzzysort.js` says `v3.0.2`; that comment is stale upstream. The version is the package's,
3.1.0, as its `package.json` says.
