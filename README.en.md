<p align="center">
  <img src="icon.svg" width="80" height="80" alt="Visible Git logo">
</p>

<h1 align="center">Visible Git</h1>

<p align="center">DeepSeek Harness plugin · AI development roadmap</p>

<p align="center">Visualize AI development branches, progress and review in one roadmap.</p>

<p align="center">
  <b>English</b> · <a href="README.md">中文</a>
</p>

<p align="center">
  <a href="https://github.com/Flinco666/visible-git/releases/tag/v0.3.0-alpha.1"><img src="https://img.shields.io/badge/release-v0.3.0--alpha.1-27786c" alt="Alpha release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/host-DeepSeek%20Harness-4668a5" alt="DeepSeek Harness">
</p>

<p align="center"><a href="https://github.com/Flinco666/visible-git/releases/latest">Download</a> · <a href="#installation">Install</a> · <a href="#usage-and-boundaries">Usage</a> · <a href="#known-issues">Known issues</a></p>

### Do the Git thing. See the Git thing.

![xQc Git meme](docs/assets/xqc-git-meme-v2.png)

Visible Git breaks requirements into development routes and uses Git worktrees for branch workspaces. Follow tasks, dependencies, audit results and stage reports, then decide when to merge.

**Requirements → Planning → Branch execution → Review → Merge confirmation**

![Synthetic example of branches and dependencies](docs/assets/roadmap-v11-dependency-topology.png)

*The roadmap example uses synthetic test data.*

## Features

- Preview and confirm a development plan.
- Organize work into branches and nodes, and launch branch agents in separate worktrees.
- Inspect dependencies, execution status, audits and stage reports.
- Review nodes and decide whether to merge.

## Installation

This is an Alpha DSH bundle. Previous host testing used DSH 0.3.0-rc.3, Node.js 24 and Git 2.55. Other environments may differ.

1. Download and extract the release ZIP to a permanent location. If no release is available, use Code → Download ZIP.
2. In DSH, open Plugins → Add plugin → Install third-party plugin.
3. Enter the extracted directory containing `package.json` and `cordis.patch.yml`, then follow the prompts to install and enable it.
4. Open AI 路线图 in the DSH sidebar. Without an associated project, the empty state is expected.

## Usage and boundaries

Describe your goal in the project workspace. Review the plan and each node's allowed paths before starting development. Check changes, tests and audits before accepting or merging.

Project state is stored locally in `.ai-roadmap/`. Planning and summary refreshes send selected goals and repository context to the host model and may incur costs. Git worktrees share Git objects and refs, so concurrent changes and dependencies can conflict.

## Known issues

- On some Windows directories, DSH sandbox authorization may fail with `SetNamedSecurityInfoW failed (Win32 5)`, preventing commands from starting. Check workspace permissions and retain the error details.
- Stage reports were smoke-tested on the local host. Other host environments still need verification.
- Canvas drag optimization still needs interactive verification.

## Development

```sh
npm test
```

Automated tests use temporary Git repositories and mock services. Installation verification for the final release package remains pending.
