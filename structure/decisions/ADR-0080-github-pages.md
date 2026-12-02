# ADR-0080 — decision recorded under "GitHub Pages"

- Contract owner: [ops/docs-and-release.md](../ops/docs-and-release.md#github-pages)

## Decision record

- 목적과 의도: Serve the public documentation reliably from the repository's default GitHub Pages project URL (`https://aquilaxk.github.io/easyproxy/`) without requiring custom-domain registration or external DNS.
- 기존 구현 및 제약 조건: The repository previously targeted an unregistered `easyproxy.me` custom domain, leaving root-relative Markdown links, head favicons, and `deploy-docs.yml` (manual-only stable-tag dispatch) incompatible with `/easyproxy/` project hosting and unbuilt on `main`.
- 검토한 주요 대안: Register `easyproxy.me` and configure external A/AAAA DNS records; proxy via Cloudflare; retire the custom domain and publish directly at `https://aquilaxk.github.io/easyproxy/` with Astro `base: "/easyproxy"`.
- 선택한 방식: Keep GitHub Actions Pages hosting (`build_type: "workflow"`), retire `easyproxy.me` for docs, configure `site: "https://aquilaxk.github.io"` and `base: "/easyproxy"` in `docs-site/astro.config.mjs` with a build-time rehype base-path rewriter (`rehype-base-path.mjs`), enforce `/easyproxy/` prefix and retired-host rejection in `internal-links.mjs`, and deploy `main` on `push` (`docs-site/**`, `.github/workflows/deploy-docs.yml`) and `workflow_dispatch`.
- 다른 대안 대신 이 방식을 선택한 이유: Direct GitHub project Pages hosting removes domain-registration and DNS dependencies while keeping HTTPS and deployment self-contained in GitHub Actions.
- 장점, 단점 및 영향: Public links and assets resolve immediately under `/easyproxy/`, and `telemetry.easyproxy.me` (the separate Cloudflare Worker collector) remains unchanged aside from updating its browser CORS origin to `https://aquilaxk.github.io`. All non-telemetry docs links must retain the `/easyproxy/` prefix.
