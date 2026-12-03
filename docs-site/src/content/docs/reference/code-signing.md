---
title: Windows Code Signing
description: Current signing status of EasyProxy downloads, how to verify a download, and the planned SignPath code signing policy.
---

EasyProxy release files are currently unsigned. The Windows files (the standalone `epx.exe` and the
desktop installer `EasyProxy-<version>-windows-x64.msi`) have no Authenticode signature, and the macOS
app is neither signed with an Apple Developer ID nor notarized. Windows signing through
[SignPath Foundation](https://signpath.org) and macOS notarization are planned.

## What you will see now

- **Windows:** SmartScreen may ask once (**More info → Run anyway**).
- **macOS:** Gatekeeper blocks the first launch. Open **System Settings → Privacy & Security**, click
  **Open Anyway** next to EasyProxy, or run `xattr -dr com.apple.quarantine /Applications/EasyProxy.app` once.
- **Verification still works:** every release file has a `.sha256` next to it on the release page, and the
  desktop updater checks its minisign signature (`.msi.sig`, `latest.json`) before installing an update.

## Why signing is planned

A signed file tells Windows, SmartScreen and antivirus products who published it and that nobody
changed it after the build. Signing can reduce unsigned-binary warnings and false positives like the
one reported in [#7207](https://github.com/AquilaXk/easyproxy/issues/7207). It does not guarantee SmartScreen acceptance or prove that a file is
safe: [Microsoft explains](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation) that newly signed binaries can still trigger reputation warnings.

## Code signing policy

<!-- The SignPath attribution ("Free code signing provided by SignPath.io, certificate by SignPath Foundation") must return here once SignPath signing is live. -->

This policy applies once SignPath signing is live. Until then, no release file is signed.

- Committers and reviewers: [AquilaXk](https://github.com/AquilaXk)
- Approvers: [AquilaXk](https://github.com/AquilaXk)

Every signing request for a release will be approved by hand in SignPath before the certificate is
used. Only binaries built from this repository's source by GitHub Actions will be signed. Third-party
files bundled with a release, such as the prebuilt keyring addons, keep their upstream form; the
SignPath Foundation policy forbids signing them with the project certificate.

### Privacy

easyproxy sends one anonymous daily usage summary (a per-day install hash that changes daily, version, release channel, platform, install channel, provider kind, coarse model family, active minutes and request, token and error counts; never prompts, model outputs, keys, accounts, hostnames or paths) to telemetry.easyproxy.me, and only after the person installing or operating it has seen the notice in the dashboard or an interactive CLI prompt and has not declined. It can be turned off in that notice, in the Windows installer ("Send anonymous usage statistics", checked by default), in Proxy details, or with epx telemetry disable, EPX_TELEMETRY=0 or DO_NOT_TRACK=1. Only project-wide aggregates of this anonymous data are public. A separate public leaderboard profile is off unless you connect one yourself (dashboard Home or epx telemetry profile connect); it shares only a chosen handle, display name and colour and your daily request, token and model-family totals, never your anonymous telemetry ID, and disconnecting deletes it. Everything else goes only to the providers and services you configure. To look for new versions, easyproxy also reads release metadata from GitHub and the npm registry, and those version checks carry none of your prompts or credentials. See [Telemetry and Privacy](/guides/telemetry/).

## Verifying a download

Today, compare each file's SHA-256 with the `.sha256` next to it on the release page
(`Get-FileHash <file> -Algorithm SHA256` in PowerShell). Once Windows signing is live, you can also check
the signature:

```powershell
Get-AuthenticodeSignature .\EasyProxy-<version>-windows-x64.msi | Format-List Status, SignerCertificate
Get-AuthenticodeSignature .\epx.exe | Format-List Status, SignerCertificate
```

A signed release reports `Status : Valid` and a signer certificate whose subject names
`SignPath Foundation`. In Explorer, the same information is under **Properties → Digital
Signatures**.

## What gets signed

These are the files planned for signing once SignPath signing is live.

| File | Signed contents |
|---|---|
| `epx-<version>-bun-windows-x64.zip` | `epx.exe` inside the archive. The zip and its `.sha256` are built from the signed binary. |
| `EasyProxy-<version>-windows-x64.msi` | The installer, plus every `.exe` it installs (the desktop app and its bundled `epx.exe`). |

The desktop updater signature (`.msi.sig`) and `latest.json` are produced from the signed
installer, so in-app updates install the same bytes the release page offers.

Each release page states, under **Code signing**, whether that release's Windows files were
actually signed. The statement comes from what the release run recorded for each file: a file
counts as signed only when the run used the `release-signing` policy and the verified signed file
replaced the unsigned one, and only when the recorded SHA-256 matches the file the release
publishes. A file without such a record, for example one rebuilt by a re-run whose record did
not reach the release job, is listed as not recorded and treated as not code-signed. A release
whose run recorded no outcome says its Windows files are not code-signed. The policy link
appears on every release either way.

## For maintainers

The release workflow (`.github/workflows/release.yml`) signs through the official
`signpath/github-action-submit-signing-request` action. It reads one secret and three repository
variables:

| Name | Kind | Value |
|---|---|---|
| `SIGNPATH_API_TOKEN` | secret | API token of the SignPath CI user |
| `SIGNPATH_ORGANIZATION_ID` | variable | SignPath organization ID |
| `SIGNPATH_PROJECT_SLUG` | variable | `easyproxy` |
| `SIGNPATH_SIGNING_POLICY_SLUG` | variable | `test-signing` today; `release-signing` once the certificate is issued |

SignPath artifact configurations: `windows-standalone-zip` (one `epx.exe` at the zip root) and
`windows-msi-zip` (one `.msi` at the zip root, deep-signed).

A missing signing account never blocks a release; a half-configured one does. What a run does depends on the setup:

| Policy | Dry run | Real release |
|---|---|---|
| No token | Unsigned, with a notice | Unsigned, with a notice |
| Token with a missing variable or a malformed value | Unsigned, with a warning | The release fails |
| Any other policy slug (a typo) | Signed with the test certificate, kept only as a workflow artifact | The release fails |
| `test-signing` | Signed with the test certificate, kept only as a workflow artifact | Unsigned, with a notice; a test certificate never ships |
| `release-signing` | Signed and verified as trusted | Signed and verified as trusted |

If a signing request fails, times out or is rejected, or if verification fails, a real release
fails; nothing unsigned ships by accident once `release-signing` is set. A dry run keeps going: a
test-signed file that fails to swap in logs a warning and the original unsigned file stays, and a
failed `release-signing` step leaves the unsigned file in the dry-run artifacts. An MSI retains its
original updater signature when present; the standalone `epx.exe` has no updater signature.

**Switching to the production certificate.** Once SignPath issues it, set the repository variable
`SIGNPATH_SIGNING_POLICY_SLUG` to `release-signing` (Settings → Secrets and variables → Actions →
Variables). No workflow change is needed. From then on, every release, including a dry run, opens
two signing requests (the standalone binary and the installer). An approver must approve both in
[app.signpath.io](https://app.signpath.io) while the run waits. The workflow waits up to an hour
per request before the request fails, which fails a real release.

**Testing without publishing.** The **Windows signing test** workflow
(`.github/workflows/windows-signing-test.yml`, manual dispatch only, no inputs) builds `epx.exe`
and the MSI on GitHub-hosted Windows runners, signs both with `test-signing`, verifies the
signatures, and keeps the test-signed files as short-lived workflow artifacts. It publishes
nothing and never uses the release policy.
