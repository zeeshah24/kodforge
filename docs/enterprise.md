# Enterprise rollout

[← README](../README.md)

Host the Kodforge marketplace in company Git. Publish a reviewed, protected release tag and pin it with `ref`. For a private repository, configure Git credentials on developer machines rather than putting tokens in settings.

Turn on an organization-specific dependency policy in the target repository's `kodforge.config.json`:

```json
{"dependencyPolicy":{"enabled":true,"scope":"always","registryPattern":"codeartifact"},"governance":{"securityReview":"always"}}
```

Example [managed-settings.json](https://code.claude.com/docs/en/settings-reference#combine-with-extraknownmarketplaces) for a GitHub-hosted marketplace. Replace the repository and tag with your own. Add this entry to your existing allowlist rather than replacing entries your organization still needs.

```json
{
  "extraKnownMarketplaces": {
    "kodforge-dev": {
      "source": { "source": "github", "repo": "acme-corp/kodforge", "ref": "v0.1.0" }
    }
  },
  "strictKnownMarketplaces": [
    { "source": "github", "repo": "acme-corp/kodforge", "ref": "v0.1.0" }
  ],
  "enabledPlugins": {
    "kodforge@kodforge-dev": true
  }
}
```

For a team-only rollout, put `extraKnownMarketplaces` and `enabledPlugins` in the target repo's `.claude/settings.json`. Developers must trust the folder and should install Kodforge with `claude plugin install kodforge@kodforge-dev --scope project`, then reload plugins. Project settings cannot override managed policy.

| Claude Code policy | Effect on Kodforge |
| --- | --- |
| `strictKnownMarketplaces` | The configured marketplace source must match the allowlist; an empty list blocks all sources. |
| `blockedMarketplaces` | A matching source blocks registration and plugin downloads or updates. |
| `allowManagedHooksOnly: true` | Kodforge hooks run only if managed `enabledPlugins` force-enables the exact plugin ID. |
| `disableAllHooks: true` | In managed settings, disables Kodforge's hooks even when force-enabled. Don't rely on workflow gates without hooks. |
| Managed `enabledPlugins` set to `false` for Kodforge | Blocks installation at every scope and hides Kodforge from the marketplace. |

- Put Node.js 18+ on Claude Code's PATH and set `models` in `kodforge.config.json` to models your organization allows.
- Remote marketplace copies can be edited by users. For stronger tamper resistance, deploy the marketplace to an admin-writable-only directory (including its parents), register its absolute path as a managed `directory` source, and allowlist that source if required. Keep the plugin's relative `"./"` source so its hooks run from that directory. Kodforge remains a workflow guardrail, not a sandbox.
- For Jira, use an organization-approved Atlassian MCP server or the `JIRA_*` environment variables described above. If required by your organization, enable and configure `dependencyPolicy` for approved registries and packages.
