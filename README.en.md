<p align="center">
  <img src="icon.svg" width="80" height="80" alt="Visible Git logo">
</p>

<h1 align="center">Visible Git</h1>
<p align="center">Visual AI development roadmaps for DeepSeek Harness</p>
<p align="center"><a href="README.md">中文</a> · <b>English</b></p>
<p align="center">
  <a href="https://github.com/Flinco666/visible-git/archive/refs/heads/main.zip"><img src="https://img.shields.io/badge/version-v0.4.0--alpha.2-27786c" alt="Source version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/host-DeepSeek%20Harness-4668a5" alt="DeepSeek Harness">
</p>
<p align="center"><a href="https://github.com/Flinco666/visible-git/archive/refs/heads/main.zip">Download main ZIP</a> · <a href="#install-and-use">Installation</a> · <a href="CHANGELOG.md">Changelog</a></p>

### Do the Git thing. See the Git thing.

![xQc Git meme](docs/assets/xqc-git-meme-v2.png)

A visual AI development roadmap and Git branch collaboration plugin for DeepSeek Harness (DSH). Turn requirements into independently reviewable branches, develop in Git worktrees, receive stage reports in the main conversation, and merge after user approval.

**Requirements → AI plan → parallel branch development → stage reports → user acceptance → confirmed merge**

## What’s new in v0.4.0-alpha.2

- Installation supports DSH 0.4.0-rc.2. The latest stage report displays current acceptance and marks it unknown if the live query fails.
- Historical reports preserve human approval tied to the run and code version, and successful delivery commits. Insufficient historical evidence is shown as unconfirmed.

## What’s new in v0.4.0-alpha.1

- Short, project-local worktree paths. Existing worktrees are preserved. Each Git invocation uses long-path support on Windows without changing global Git settings.
- Read-only Files and Commits views with bounded previews, search, image previews, diffs and verified historical receipts. Project, branch and session identities are checked by the host. Explorer/VS Code actions are limited to verified directories.
- Test evidence distinguishes actual local results, manual records and executor reports. Run the built-in Node test runner only on trusted project code. Failed and interrupted current tests block acceptance. Merge requires an explicit human decision and fresh Git state.
- Environment diagnostics, interrupted-work recovery, stage file summaries and developer statistics. Export acceptance reports locally in Markdown, HTML or JSON; sensitive material is omitted by default. Token metrics depend on actual host telemetry.
- CI checks and package verification cover Windows, Linux and macOS runners. The local path fallback cannot remove all operating-system path limits.

![Read-only file browser](docs/assets/alpha4-files.png)

![Development statistics](docs/assets/alpha4-metrics.png)

## Install and use

1. Use DSH 0.4.0-rc.2 with Node.js 24 or later and Git. This release declares the host version exercised in Windows Web Host testing.
2. Extract the package to a permanent directory. In the DSH plugin manager, choose third-party installation and enter the directory containing `package.json` and `cordis.patch.yml`. The existing plugin ID is `@local/ai-roadmap`.
3. Open AI 路线图 in the sidebar. Initialize an independent repository or explicitly associate an existing project.
4. Describe the requirements and inspect the branches, allowed paths, and dependencies. Confirm the plan and decide whether to start work. Branches and worktrees are created upon execution.
5. Review stage reports, archived artifacts, tests and Git audits. Confirm node acceptance and merging, then continue with branches whose prerequisites are delivered.

## Alpha.2 changes

- HTTP and RPC routes use the host's authentication and require an authenticated owner principal. Project, session and filesystem boundaries are checked; confirmed owner-directed cross-project operations remain available.
- Initial planning uses a single host model stream. The interface displays the planning phase and received content length. Planning receipts include elapsed time, call count and available host usage data. Aggregate tokens and cached input are not billing amounts.
- Durable stage reports and scoped artifacts survive worktree cleanup. The interface supports image enlargement, text previews, supported document downloads and actionable archive errors.
- Layered dependency graphs support fit, zoom, pan, manual ordering of cards within the same dependency column, and saved layouts by graph topology.

![Roadmap UI rendered using an isolated test project](docs/assets/alpha2-roadmap.png)

![Real DSH conversation showing the isolated simulated-executor stage report](docs/assets/alpha2-stage-report.png)

![25-branch layout test](docs/assets/alpha2-roadmap-25.png)

*Rendered using isolated test data.*

## Boundaries

Local project state lives in `.ai-roadmap/`. Planning and manual summary refreshes invoke the selected host model and may incur costs. Git worktrees share Git refs and objects. Review test evidence, path audits and merge conflicts before approving changes.

On Windows, a `SetNamedSecurityInfoW failed (Win32 5)` error indicates a host workspace authorization failure. Preserve the diagnostic and check the independent workspace authorization. A command that did not start has no passing test result. Other DSH versions and operating systems require separate verification.

Run `npm test` for isolated Git regression tests (including mocked model and executor services). The Alpha.2 candidate passed 98 automated tests and was installed into a clean DSH 0.3.0-rc.3 profile.

MIT license.


Before upgrading from Alpha.1, back up the project .ai-roadmap/ data and retain the previous package. A full in-place upgrade still needs separate validation.
