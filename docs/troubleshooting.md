# Troubleshooting

[← README](../README.md)

Update via Claude Code's plugin manager then run `/reload-plugins` or restart. A local marketplace reads the checkout; update that checkout before reloading. State lives in the target repository, not the plugin cache.

| Symptom | What to do |
| --- | --- |
| Command missing or hook cannot find node | Confirm installation, reload and verify Node is on Claude Code's PATH. |
| Next phase blocked | Check phase.js status and the error. Record missing evidence in the right phase; do not edit state/logs. |
| New failure line | Compare CHECK output with the recorded baseline; fix only the change's regressions. |
| Security review lacks origin/HEAD | Configure the repository's origin default branch or explicitly agree an appropriate risk-based policy with the developer. |
| Dependency rejected | Authenticate to the configured registry or review/update the appropriate allowlist outside the workflow. |
| Jira credentials or issue rejected | Confirm the origin, environment, issue permissions, and API authentication mode. |
| Usage missing | Check CLAUDE_CONFIG_DIR and whether this checkout has persisted transcripts. |

Script acceptance: `node test/smoke.js`. Plugin manifests: `npx -y @anthropic-ai/claude-code@latest plugin validate .`.
