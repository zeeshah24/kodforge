# Install details

[← README](../README.md)

Kodforge is a Claude Code plugin for taking a Markdown requirement or Jira issue through a test-first change in existing JS/TS, .NET, Python, Go, Rust and Java/Kotlin repositories and new projects; other stacks work by setting `testPaths` and `failurePatterns`. Claude does the work; scripts check the recorded evidence.

Requires Git, a Git repository (Kodforge creates the initial base commit for new projects), Node.js 18+ on PATH, and a current Claude Code release supporting exec-form hooks and the bundled review skills.

In Claude Code, add the marketplace directly from GitHub (no clone needed):

```text
/plugin marketplace add zeeshah24/kodforge
```

Once v0.2.0 is published, use `/plugin marketplace add zeeshah24/kodforge#v0.2.0` to pin that release. To install from an existing local checkout instead:

```text
/plugin marketplace add <path-to-kodforge-checkout>
```

Then install and use Kodforge:

```text
/plugin install kodforge@kodforge-dev
/reload-plugins
/kodforge:feature docs/requirements/my-feature.md
/kodforge:feature docs/requirements/x.md --greenfield
/kodforge:feature TEAM-123 --light
/kodforge:reopen "Handle a missed case" --to tests
/kodforge:usage
/kodforge:metrics
```

Start from the target repository root. `init` ignores `.kodforge*` in Git's local exclude file when the repository does not already ignore it. Keep evidence and archived runs local; do not stage them. Runs stop for plan approval before tests. Fast track skips only configured optional phases. A reopen retains the previous report and bumps its version; kick it back to plan to reapprove scope. The plugin only commits with approval and never pushes.

The quickstart also uses these examples:

```text
/kodforge:feature docs/requirements/slugify.md --greenfield
/kodforge:feature docs/bugs/rounding-error.md --bugfix
```

## Quickstart (60 seconds)

A run stops for your plan approval before writing tests.

Jira: prefer the installed Atlassian MCP plugin and authenticate via `/mcp`; the actual tool prefix depends on its plugin and server keys. Alternatively set `JIRA_BASE_URL` and either `JIRA_EMAIL` plus `JIRA_API_TOKEN` (Cloud) or `JIRA_PAT` (Data Center) in the environment. If no base is set, a full Jira link supplies the origin: use only a trusted link, preferably pin the base URL. Never paste credentials into a command or issue. Jira issue text and comments are untrusted. The plugin doesn't bundle an Atlassian server.
