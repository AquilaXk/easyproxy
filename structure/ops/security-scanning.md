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
| Trivy (`trivy.yaml`: vulnerabilities, secrets, Dockerfile misconfigurations) | HIGH and CRITICAL left after `.trivyignore` | LOW and MEDIUM counts |
| Semgrep (`p/default`, `p/typescript`, `p/rust`, `p/github-actions`, `p/secrets`) | ERROR left after inline `nosemgrep` and `.semgrepignore` | WARNING and INFO counts and the five most frequent rules |

Exit 2 means a tool is missing or failed to run. The scan reads the working tree, so run it from a clean checkout or
worktree when comparing with CI.

## CI

`.github/workflows/security-scan.yml` runs on push to `main`, pull requests, a weekly schedule, and manual dispatch.
The `trivy` and `semgrep` jobs install the pinned versions (`aquasecurity/setup-trivy` with `v0.76.2`, `pip install
semgrep==1.187.0`) and call `bun run security:scan --trivy-only|--semgrep-only --sarif-dir sarif`. Each job then uploads
its SARIF to GitHub code scanning (categories `trivy` and `semgrep`), skipped for fork pull requests whose token cannot
write security events. `tests/ci-workflows/security-scan-config.test.ts` fails when the workflow versions drift from the
script or when the workflow repeats a Semgrep ruleset.

Raise a pinned version in the script constants and the workflow together.

## Suppressing a finding

Fix first. Suppress only a confirmed false positive or an unfixable upstream issue, and always give the reason.

- Semgrep: an inline comment on the flagged line, `// nosemgrep: <rule-id> -- <reason>` (Rust uses the same `//`
  form, and a block comment line may end with `nosemgrep: <rule-id> -- <reason>`). Whole paths that are generated
  or vendored go in `.semgrepignore`, which also skips tests and fixtures (they hold fake credentials and insecure
  WebSocket URLs, and scanning them multiplies the run time). Setting `.semgrepignore` replaces Semgrep's built-in defaults.
- Trivy: an ID in `.trivyignore` with a comment block above it naming the reason and a review date. The config test
  rejects an ignore entry without a comment.

## SonarCloud

`.github/workflows/sonarcloud.yml` analyses the repository with `sonar-project.properties` (organization `aquilaxk`,
project key `AquilaXk_easyproxy`) on push to `main`, pull requests, and manual dispatch, with a full-history checkout so
SCM blame works. The `SONAR_TOKEN` repository secret is configured and Automatic Analysis is off, so CI is the only
analysis. When the secret is empty, which also holds for fork pull requests, the job passes and prints a notice instead of
scanning.

To rotate the token, generate a new one on sonarcloud.io under My Account > Security, run `gh secret set SONAR_TOKEN`,
and revoke the old one. A fresh project setup needs the same token, plus Administration > Analysis Method > Automatic
Analysis turned off.
