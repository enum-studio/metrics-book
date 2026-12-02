# API runtime image

Use Node 24.22.3 on Debian trixie slim, pinned by digest on 20 November 2026.
The [security release](https://nodejs.org/en/blog/release/v24.22.3) updates
undici and fixes Node's HTTP and TLS issues. Trixie aligns the API with jobs
and anfra and has a fixed zlib package where bookworm has an unfixed critical
finding. Keep package managers and build tools out of the runtime. The frozen
pnpm graph binds development tools as optional peers, so packaging retains the
closure of production dependencies, installed optional dependencies and required
peers. Optional peers survive only when a production dependency requires them.
The packaging test imports the retained runtime libraries. This stops being
right when the API needs a different Debian release or a production feature
requires one of those optional peers; that feature must declare its dependency.
