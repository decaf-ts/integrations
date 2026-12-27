# ripgrep executable resolution

The filesystem search module (`src/fs/search`) no longer stores a ripgrep
executable in git. The search module never invokes a host-installed `rg` from
`PATH`; it resolves an explicitly configured binary, a packaged binary provided
by the consumer, or a cached binary that was fetched on demand and verified by
SHA-256.

## On-demand verified download

`ensureRipgrepBinary()` (used by `RipgrepSearch`) downloads the pinned official
ripgrep release when no local executable is available, verifies both the
archive and the extracted executable against the pinned SHA-256 checksums, and
writes the executable atomically to the user cache directory:

- Linux/macOS: `$XDG_CACHE_HOME/decaf-ts/ripgrep/<version>/<platform>-<arch>/rg`
  (default `~/.cache/decaf-ts/ripgrep/<version>/<platform>-<arch>/rg`)
- Windows: `%LOCALAPPDATA%/decaf-ts/ripgrep/<version>/<platform>-<arch>/rg.exe`

Resolution order: explicit override → packaged candidate under
`assets/ripgrep/<platform>-<arch>/<rg|rg.exe>` → cached executable → on-demand
download. Packaged and cached executables for a pinned platform are re-verified
against the pinned executable SHA-256 before use; a mismatch fails closed (or is
replaced by a verified download when `ensureRipgrepBinary()` is used and download
is enabled).

Overrides:

- `DECAF_RIPGREP_BINARY` (or `HARNESS_RIPGREP_BINARY`) selects an existing
  executable and skips the download. Explicit overrides are trusted by
  configuration and are not checksum-verified.
- `DECAF_RIPGREP_CACHE_DIR` overrides the cache root and is treated as trusted
  configuration. Cached executables for a pinned platform are still re-verified
  against the pinned executable SHA-256 before use.
- `DECAF_RIPGREP_DOWNLOAD=0` disables network fetching and fails closed with
  `SEARCH_BINARY_MISSING` when no local binary exists.

Download hardening: HTTPS only, allowlisted GitHub hosts on the initial and
redirect URLs (at most 5 redirects), 32 MiB archive cap, 64 MiB bounded gunzip,
60 s total deadline, strict tar header-checksum/octal-size/exact-path validation,
`timingSafeEqual` SHA-256 comparison, and an atomic temp-file + rename cache
write (`0o755`).

## Pinned release

| Field | Value |
|:--|:--|
| Version | ripgrep 15.2.0 (rev e89fff89ac) |
| Target | `x86_64-unknown-linux-musl` (statically linked) |
| Archive | `ripgrep-15.2.0-x86_64-unknown-linux-musl.tar.gz` from the official `BurntSushi/ripgrep` GitHub release |
| Archive SHA-256 | `33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c` |
| Executable SHA-256 | `e62198eb19b136b88c330af83647b5a962cb99b6b1f066758568f12de1974849` |

The checksums and archive path are pinned in `src/fs/search/binary.ts`
(`RIPGREP_RELEASES`). A missing platform target fails closed with
`SEARCH_BINARY_MISSING` instead of falling back to a host `rg`.

## License

ripgrep is dual-licensed under the MIT license and the Unlicense. See
<https://github.com/BurntSushi/ripgrep/blob/master/LICENSE-MIT> and
<https://github.com/BurntSushi/ripgrep/blob/master/UNLICENSE>. The downloaded
release archive includes `LICENSE-MIT`, `UNLICENSE`, and `COPYING`.
