# Packaged ripgrep

This directory vendors the ripgrep executable used by the filesystem search
module (`src/fs/search`). The search module never invokes a host-installed
`rg` from `PATH`; it resolves an executable from this directory inside the
published package.

## Vendored build

| Field | Value |
|:--|:--|
| Version | ripgrep 15.2.0 (rev e89fff89ac) |
| Target | `x86_64-unknown-linux-musl` (statically linked) |
| Directory | `linux-x64/rg` |
| SHA-256 | `e62198eb19b136b88c330af83647b5a962cb99b6b1f066758568f12de1974849` |

The executable is copied from the static musl ripgrep build shipped by the
upstream Codex distribution (`@openai/codex-linux-x64`,
`vendor/x86_64-unknown-linux-musl/codex-path/rg`). It is unmodified.

## Adding another platform

Add a new `<platform>-<arch>` directory containing `rg` (or `rg.exe` on
Windows) with the same upstream release. `src/fs/search/binary.ts` resolves
the directory from `process.platform` and `process.arch`; a missing target
fails closed with `SEARCH_BINARY_MISSING` instead of falling back to a host
`rg`.

`src/assets` is copied to `lib/assets` and `dist/assets` by `build-scripts`,
so the executable ships with the package without a manifest `files` change.

## License

ripgrep is dual-licensed under the MIT license and the Unlicense. See
<https://github.com/BurntSushi/ripgrep/blob/master/LICENSE-MIT> and
<https://github.com/BurntSushi/ripgrep/blob/master/UNLICENSE>.
