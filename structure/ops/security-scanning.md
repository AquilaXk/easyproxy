# Security Scanning

Trivy and Semgrep run the same way on a developer machine and in CI. Both go through
`scripts/security-scan.ts`, which holds the Semgrep rulesets, the severity gates, and the pinned tool versions.

## Local command

```bash
bun run security:scan                 # Trivy, then Semgrep
bun run security:scan --trivy-only
bun run security:scan --semgrep-only
bun run security:scan --sarif-dir out # also write out/trivy.sarif and out/semgrep.sarif
```

Install the tools with `brew install trivy semgrep`. A missing tool prints this hint and exits 2. A tool whose version
differs from the CI pin (`TRIVY_VERSION`, `SEMGREP_VERSION` in the script) prints a warning and still runs. Semgrep
always runs with `--metrics=off`.

## Gate

| Tool | Blocks (exit 1) | Printed, never blocks |
| --- | --- | --- |
| Trivy (`trivy.yaml`: vulnerabilities including `devDependencies`, secrets, Dockerfile misconfigurations) | HIGH and CRITICAL left after `.trivyignore` | LOW and MEDIUM counts |
| Semgrep (`p/default`, `p/typescript`, `p/rust`, `p/github-actions`, `p/secrets`) | ERROR, HIGH, and CRITICAL left after inline `nosemgrep` and `.semgrepignore` | WARNING, INFO, MEDIUM, and LOW counts, the five most frequent rules, and non-blocking scan errors grouped by type and unique file count |

Trivy sets `pkg.include-dev-deps: true` in `trivy.yaml` so `devDependencies` across `bun.lock`, `gui/bun.lock`,
`desktop/bun.lock` (where `@tauri-apps/cli` is a devDependency), and `docs-site/bun.lock` are scanned alongside
production packages and Rust `Cargo.lock` trees. `.github/workflows/dependency-audit.yml` provides the registry-native
companion gate (`bun audit --audit-level=high` across all four Bun lockfile trees plus `cargo audit` on every tracked
`Cargo.lock`).

Exit 2 means a tool is missing or failed to run. The scan reads the working tree, so run it from a clean checkout or
worktree when comparing with CI.

## CI

`.github/workflows/security-scan.yml` runs on push to `main`, pull requests, a weekly schedule, and manual dispatch.
The `trivy` and `semgrep` jobs install the pinned versions (`aquasecurity/setup-trivy` with `v0.76.2`, `pip install
semgrep==1.187.0`) and call `bun run security:scan --trivy-only|--semgrep-only --sarif-dir sarif`.
`scripts/security-scan.ts` strips `nosemgrep`-suppressed entries from `semgrep.sarif` before upload so reviewed
suppressions do not open alerts in GitHub code scanning. Each job then uploads its SARIF to GitHub code scanning
(categories `trivy` and `semgrep`), skipped for fork pull requests whose token cannot write security events.
`tests/ci-workflows/security-scan-config.test.ts` fails when the workflow versions drift from the script or when the
workflow repeats a Semgrep ruleset.

Raise a pinned version in the script constants and the workflow together.

## Suppressing a finding

Fix first. Suppress only a confirmed false positive or an unfixable upstream issue, and always give the reason.

- Semgrep: an inline comment on the flagged line, `// nosemgrep: <rule-id> -- <reason>` (Rust uses the same `//`
  form, and a block comment line may end with `nosemgrep: <rule-id> -- <reason>`). Whole paths that are generated
  or vendored (including `src/generated/` and `src/adapters/cursor/gen/`) go in `.semgrepignore`, which also skips
  tests and fixtures (they hold fake credentials and insecure WebSocket URLs, and scanning them multiplies the run
  time). Setting `.semgrepignore` replaces Semgrep's built-in defaults.
- Trivy: an ID in `.trivyignore` with a comment block above it naming the reason and a review date. The config test
  rejects an ignore entry without a comment.

## SonarCloud

`.github/workflows/sonarcloud.yml` analyses the repository with `sonar-project.properties` (organization `aquilaxk`,
project key `AquilaXk_easyproxy`) on push to `main`, pull requests, and manual dispatch, with a full-history checkout so
SCM blame works. The `SONAR_TOKEN` repository secret is configured and Automatic Analysis is off, so CI is the only
analysis. When the secret is empty, which also holds for fork pull requests, the job passes and prints a notice instead of
scanning.

### Scope

The scanner (CLI 8) uses SonarCloud's "new analysis scope": the whole checkout is analysed, and `sonar.sources`,
`sonar.tests`, and `sonar.test.exclusions` have no effect (the log says so). `sonar-project.properties` therefore sets
only `sonar.exclusions` and `sonar.cpd.exclusions`; `sonar.scanner.scanAll` belongs to the .NET scanner and does not
apply. In scope: `src`, `gui/src`, `desktop`, `native`, `scripts`, `bin`, `docker`, `services`, `app` (Swift menu bar
and widget code), `docs-site` components and libraries, the workflows, and the Dockerfile. Out of scope:

- Build output, vendored trees, `src/generated`, tests, and fixtures.
- Data and generated files: `scripts/model-metadata.source.json` (about 90k lines), the Cursor protobuf module, the
  `structure/manifest.json` index, `docs-site/src/data`, and `docs-site/src/content`.
- The eleven GUI locale tables, `gui/src/i18n/slices`, and `gui/src/i18n/v2-pages`. They are key/value text, they were
  about 57k lines, and translated labels containing "credential" or "auth" trip the hard-coded-secret rules (S6418,
  S2068). Logic in `gui/src/i18n` (loader, provider, shared helpers, label modules) stays in scope. A new locale file
  must be added to `sonar.exclusions`; the config test fails when a table over 1000 lines is not excluded.
- Swift test targets under `app/Sources/*Tests`.

The first analysis counted 907,933 lines. The exclusions remove about 160k, which leaves roughly 745k lines of code that
are all maintained product, tooling, and workflow code.

### Coverage

"Coverage on new code" is a quality gate condition, and SonarCloud only has a value for it when a report is sent.
`sonarcloud.yml` runs `bun scripts/test.ts --coverage --coverage-reporter=lcov --coverage-dir=coverage` after the
install and before the scan, on the same Bun pin as `ci.yml`. That is the whole suite on one Linux runner, because
`ci.yml` itself only runs the changed-file selection and has no full-suite report to hand over; reusing it through an
artifact and `workflow_run` would add a second trigger and a version-matching problem for no saving.

- One report per lane. `scripts/test.ts` splits the full suite into the parallel lane plus one fresh Bun process per
  isolated serial file, and every process writes `lcov.info` into its `--coverage-dir`. `scripts/lib/coverage-lane-dirs.ts`
  rewrites the directory to `coverage/<lane>/`, so no lane overwrites another (`tests/ci-workflows/test-runner-coverage-lanes.test.ts`).
  `sonar.javascript.lcov.reportPaths=coverage/*/lcov.info` reads them all, and SonarCloud merges reports that name the
  same file. `coverage/` is gitignored.
- Paths. Bun writes `SF:` lines relative to the working directory (for example `src/router.ts`), which SonarCloud resolves from the project root.
- Measured scope. `sonar.coverage.exclusions` leaves `src/` as the only measured code. Scripts, Rust, Swift, the docs
  site, and `gui/` have no lcov producer in this job, so counting them would pin the new-code figure near zero. `gui/`
  has its own Bun suite that runs from `gui/`, so its `SF:` paths are relative to that directory; merging it needs a
  path rewrite and is not done. A source file no test imports has no lcov entry and counts as uncovered.
- Platform. Tests that only run on macOS or Windows (the `tests/windows` suite, platform-gated cases) do not contribute on the
  Linux runner.
- The test step has `continue-on-error`. `ci.yml` is the pass/fail gate for tests, and a failing test here must not
  hide the analysis; the scan uses whatever lcov files were written.
- Do not change the quality gate to fit the number. The gate is a SonarCloud setting, not part of this repo.

### Suppressing a SonarCloud finding

Fix first. A false positive or accepted risk gets one `sonar.issue.ignore.multicriteria` entry in
`sonar-project.properties`: one rule key, the narrowest file or tooling directory, and a comment line directly above it
that states why. Never ignore a rule across `src/`. For JS/TS analyzer rules on a single product-code line, put
`// NOSONAR: <reason>` on that line instead (taint and secret rules, which have no reliable line comment, use
the properties file). The config test rejects an entry without a rule, a path, or a reason, and a catch-all path.

The 2026-12 triage of the first 105 vulnerabilities:

| Rule | Count | Verdict |
| --- | --- | --- |
| `secrets:S6691` embedded Google OAuth client secret in the Antigravity OAuth provider | 1 | Resolved by removing that provider; no ignore entry |
| `typescript:S6418`, `typescript:S2068` in locale tables | 13 | Gone with the locale exclusion |
| `typescript:S4790` SHA-1 in `link-ws-transport.ts`, `picker-ca.ts` | 2 | `// NOSONAR`. RFC 6455 handshake; OS trust-store thumbprint (SHA-256 kept alongside) |
| `typescript:S2245` `Math.random` | 13 | `// NOSONAR` per line. Retry jitter, sampling, User-Agent pick, file-name suffixes, in-memory flow handle; none is a secret |
| `typescript:S5332` http | 7 | Six dummy base URLs for path parsing changed to `https://*.invalid`; one refusal message `// NOSONAR` |
| `tssecurity:S8707` in the two MCP servers | 2 | Ignored. The path is the parent adapter's own temp catalog, never model or network input |
| `tssecurity:S8707`, `pythonsecurity:S8705/S8707`, `jssecurity:S8476` in tooling | 17 | Ignored per file or directory. Operator-run scripts |
| `tssecurity:S5145` `scripts/release-notes.ts` | 1 | Fixed: the error body is JSON-quoted before it reaches the CI log |
| `typescript:S4036`, `javascript:S4036` PATH lookup | 30 | Ignored per file. Dev scripts, and the runtime's `ps`/`lsof`/`ss`/`netstat`/`systemctl` probes |
| `*:S6505` install without `--ignore-scripts` | 14 | Ignored. bun skips dependency scripts unless trusted, and only `bun` is; `install.sh` allows exactly `bun` |
| `githubactions:S8541` pip without `--only-binary` | 1 | Fixed: `--only-binary :all:` in `security-scan.yml` |
| `yaml:S2068` `APPLE_PASSWORD` | 2 | Ignored. Environment variable name filled from a secret |
| `rust:S2612` mode 0644 on autostart files | 2 | Ignored. Standard modes, no secret content |

To rotate the token, generate a new one on sonarcloud.io under My Account > Security, run `gh secret set SONAR_TOKEN`,
and revoke the old one. A fresh project setup needs the same token, plus Administration > Analysis Method > Automatic
Analysis turned off.
