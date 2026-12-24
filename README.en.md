# Library · `dsh-library-local`

[简体中文](README.md) | English

A local-first library plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness): a mobile-inspired Library panel, local text file store, Chinese full-text search, extractive summaries, cited passage lookup, and Agent tools for searching, reading, and saving knowledge.

Private and local by default with zero runtime dependencies. Optional features must be enabled explicitly: AI Q&A/summaries through DSH-configured model routes, and passphrase-encrypted backups written to a sync folder you control.

> **Status:** early 0.2.x release, verified on DSH `0.3.0-rc.3`, Node `24.22.3`, Windows. This is a community plugin, not an official DeepSeek plugin. It is lightweight personal-data protection, not a third-party-audited security product. See [Security boundaries](#security-boundaries-and-limitations).

| Recommended | AI answer (opt-in) | Desktop |
|---|---|---|
| ![Recommended](docs/assets/preview-mobile-recommended.png) | ![AI answer](docs/assets/privacy-mobile-ai-answer.png) | ![Desktop](docs/assets/preview-desktop.png) |

Screenshots are generated from synthetic test data; they contain no real user memories.

## Features

- **Three views**: Recommended, Favorites, All. Mobile-first layout with a responsive card grid on desktop.
- **Local library**: add/drop text, Markdown, JSON, CSV, logs, and common code files, or paste text. Read, copy, favorite, and delete items.
- **Chinese-first local search**: deterministic ranking over NFKC-normalized text, conversational-word removal, Han bigrams, and weighted keyword fields. No embedding service or external search API.
- **Extractive summaries and cited lookup**: selects real source sentences and returns original passages with titles/headings. Local mode does not generate prose; no match is reported explicitly.
- **Optional AI assistance (off by default)**:
  - Uses DSH's native `ctx.llm` routes; the plugin never reads or stores model credentials.
  - AI Q&A sends only the question and up to five locally retrieved excerpts. AI summaries send the selected document title and at most its first 12,000 characters.
  - Answers show numbered citations to original passages. AI summaries are stored separately from original text and curated summaries. Unavailable models, timeouts, truncation, or errors fall back to local extractive results.
- **Optional passphrase-encrypted backups (off by default)**:
  - Encrypts the library manifest and bodies into a single snapshot written to a folder you choose; an external sync client (OneDrive, Google Drive, Syncthing, a NAS share, etc.) handles any transfer.
  - Standard scrypt + AES-256-GCM; the passphrase is never persisted; the plugin makes no sync network requests itself.
  - Manual backup/restore with an encrypted local rollback copy before restore. No real-time multi-device merge, key rotation, or recovery-key escrow.
- **Agent tools**: `library_search`, `library_read`, `library_add`, `library_ask`. A short system-prompt section points agents to the tools without inlining personal memory.
- **Optional fixed memory snapshots**: imports available fixed sources such as `USER.md`, `STATE.md`, skill notes, and a memory-palace document on startup or manual refresh. Idempotent and preserves favorites and AI summaries.

## Requirements

- DSH: `>=0.3.0-rc.3 <0.4.0-0` (verified on `0.3.0-rc.3`)
- Node.js: `>=24.22.3`
- Browser E2E tests need Chrome/Chromium; set `CHROME_PATH` if it is not auto-detected
- Tested platform: Windows. Other platforms are not yet verified by CI or real-device tests

## Install from GitHub

Repository: <https://github.com/Ashcroft96283/dsh-library-local>

```powershell
git clone https://github.com/Ashcroft96283/dsh-library-local.git
cd dsh-library-local
pnpm install --frozen-lockfile --ignore-scripts
pnpm test
```

Install into a DSH profile (the default profile is used below; set `DSH_HOME` if you use a separate home):

1. Copy the cloned repository to a stable path for the profile, for example `<DSH_HOME>\profiles\<profile>\vendor\dsh-library-local`.
2. Edit `<DSH_HOME>\profiles\<profile>\package.json`:

```json
{
  "dependencies": {
    "dsh-library-local": "file:vendor/dsh-library-local"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "...keep existing bundles...",
        "dsh-library-local"
      ]
    }
  }
}
```

3. Install the local package and restart/reload DSH:

```powershell
# Example: use the Node/pnpm bundled with DSH to avoid relying on system PATH
$node = '<DSH install dir>\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe'
$pnpm = '<DSH install dir>\resources\runtime\x64\primary-runtime\dependencies\pnpm\bin\pnpm.cjs'
& $node $pnpm --dir "$env:DSH_HOME\profiles\<profile>" install --offline --ignore-scripts
```

The plugin has zero runtime dependencies; `esbuild`, `react`, and `react-dom` are development/test dependencies only. Open **Library** from the DSH sidebar after restarting. To uninstall, remove `dsh-library-local` from the profile's `dependencies` and `bundles`; the data directory is not deleted by default.

## Data and configuration

| Path | Contents |
|---|---|
| `%DSH_HOME%\library\` | `library.json` metadata source of truth, `blobs\<sha256>` bodies, `locks\library.lock` write lock |
| `%DSH_HOME%\library-state\settings.json` | Non-secret settings: AI toggle, provider/model, sync folder, retention. No passphrase or credentials |
| `%DSH_HOME%\library-state\rollbacks\` | Encrypted local rollback copies saved before restoring a backup |

Environment overrides:

- `DSH_LIBRARY_HOME`: library data directory
- `DSH_LIBRARY_STATE_HOME`: settings and rollback directory
- `DSH_LIBRARY_SKILLS_ROOT`: skill-memory root; defaults to `%DSH_HOME%\library-sources\skills` and reads `README.md`, `Windows\桌面图标与开机自启.md`, and `网络\GitHub可达性绕行.md` when present
- `DSH_LIBRARY_PALACE_DOC`: memory-palace document; defaults to `%DSH_HOME%\library-sources\memory-palace.md`
- `USER.md` / `STATE.md` default to files under `%DSH_HOME%`; plugin config keys `userFile`, `stateFile`, `skillsRoot`, and `palaceDoc` override them

Missing fixed sources are skipped. On first start with an empty library, all available sources are imported; later starts refresh sources that still exist and do not resurrect manually deleted optional memories. The current-state summary is marked `always: true` and is automatically restored from `STATE.md` when that file exists. `STATE.md` is split into a current summary and a chronological history entry.

## Privacy modes

Controlled from **⋮ → Privacy & Sync** in the Library panel. Everything is off by default:

1. **Local private (default)**: only reads/writes the local data directory; no model calls and no sync network requests.
2. **AI assistance**: only when the user clicks AI Q&A or AI Summary does the plugin send minimal content to the selected DSH model route; failures fall back locally. Whether a route is physically local depends on DSH configuration.
3. **Passphrase-encrypted backup**: writes only ciphertext to the chosen sync folder. External sync clients can see ciphertext files and timestamps. Use a passphrase of at least 8 characters; it is not stored, and a forgotten passphrase cannot be recovered.

For the snapshot format, sent-content limits, and test evidence, see [docs/PRIVACY_SYNC.md](docs/PRIVACY_SYNC.md).

## Security boundaries and limitations

- **Not a banking-grade crypto product**: uses standard primitives but has no third-party cryptographic audit. Local library/settings remain plaintext on disk; use OS account protection and BitLocker/full-disk encryption.
- **Manual snapshot sync, not real-time multi-device merge**: restoring replaces local data after saving an encrypted rollback copy. Concurrent offline edits are not merged automatically.
- **No protection against complete cloud rollback**: renamed/forged timestamp snapshots are rejected, but deleting every newer version and keeping an unchanged old snapshot is outside the guarantee.
- **Model output needs verification**: AI answers and summaries can be wrong; the UI labels generated content and asks you to check cited originals.
- **External trust boundaries**: model providers, sync clients, and their credentials/privacy policies are outside this plugin's control.
- **Fixed memory sources are optional**: without configured sources the plugin works as an empty local library.

See [SECURITY.md](SECURITY.md) for vulnerability reporting.

## Development and testing

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm test                 # 50 Node tests
pnpm test:e2e             # 9 original + 7 privacy/backup browser E2E groups
pnpm test:e2e:preview     # original browser E2E only
pnpm test:e2e:privacy     # privacy/backup browser E2E only
pnpm seed                 # import/refresh fixed sources (set DSH_LIBRARY_HOME to isolate)
pnpm preview              # local preview; exact 127.0.0.1 Host and same-origin Origin only
```

Browser tests are self-contained: temporary data directories, synthetic fixtures, ephemeral HTTP servers, and cleanup. AI tests use a deterministic fake model route and never call a real model. Generated screenshots/results live under the git-ignored `artifacts/` directory.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md). Planned work and explicit non-goals are in [ROADMAP.md](ROADMAP.md).

## Project layout

```text
dsh-library-local/
  package.json / cordis.patch.yml / client.js    manifest, DSH insertion patch, hand-written browser panel
  lib/
    index.js       host entry: HTTP route, tools, prompt, service wiring
    store.js       manifest/blob/lock+heartbeat/atomic writes/integrity/snapshot export+restore/search entry
    text.js        Chinese tokenization, ranking, extractive summary, passages, cited lookup
    http.js        owner-only same-origin JSON handler
    tools.js       four Agent tools
    seeds.js       fixed memory-source definitions and import
    settings.js    non-secret settings and cross-instance lock
    ai.js          optional AI Q&A/summary, minimal send, timeout/fallback
    sync.js        optional passphrase-encrypted backup, restore, encrypted rollback
    atomic.js      atomic-write helper
  scripts/         seed CLI, local preview, dependency-free CDP browser helpers
  docs/            selection notes, privacy/encryption docs, security review, public screenshots
  test/            Node tests, preview E2E, privacy/backup E2E
  .github/         GitHub Actions CI and issue templates
```

## Acknowledgements and selection notes

The interaction layout was inspired by a mobile Library UI brief. Pre-implementation open-source research, candidate licenses/versions/compatibility, and decisions are documented in [docs/SELECTION.md](docs/SELECTION.md). This is an independent implementation, not a fork of any existing plugin and not an official DeepSeek product.

## License

[MIT](LICENSE) © 2026 Jay
