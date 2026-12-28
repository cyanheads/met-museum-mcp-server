# met-museum-mcp-server - Directory Structure

Generated on: 2026-12-28 19:31:40

```text
met-museum-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.10.x/
│   ├── 0.11.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── explorer/
│   │   ├── page.ts
│   │   ├── sandbox.ts
│   │   ├── view.html
│   │   └── view.ts
│   ├── _mirror-context.ts
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── met-mirror-init.ts
│   ├── met-mirror-refresh.ts
│   ├── met-mirror-verify.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── met-museum-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       └── met-open-explorer-ui.app-resource.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── met-get-object.tool.ts
│   │       │   ├── met-list-departments.tool.ts
│   │       │   ├── met-list-objects.tool.ts
│   │       │   ├── met-open-explorer.app-tool.ts
│   │       │   └── met-search-collections.tool.ts
│   │       ├── blank-filters.ts
│   │       ├── mirror-rows.ts
│   │       └── page-limit.ts
│   ├── services/
│   │   └── met/
│   │       ├── csv-stream.ts
│   │       ├── image-url.ts
│   │       ├── met-mirror-service.ts
│   │       ├── met-service.ts
│   │       ├── mirror-refresh-worker.ts
│   │       └── types.ts
│   ├── utils/
│   │   ├── html-entities.ts
│   │   └── markdown.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── explorer/
│   │   ├── page.test.ts
│   │   └── view.test.ts
│   ├── helpers/
│   │   ├── mirror-fixture.ts
│   │   ├── read-markdown-text.test.ts
│   │   └── read-markdown-text.ts
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   └── met/
│   │       ├── csv-stream.test.ts
│   │       ├── met-mirror-service.test.ts
│   │       ├── met-service-base-url.test.ts
│   │       ├── met-service-combined-departments.test.ts
│   │       ├── met-service-deadline.test.ts
│   │       ├── met-service-error-page.test.ts
│   │       ├── met-service-upstream-blocked.test.ts
│   │       ├── met-service-upstream-rate-limited.test.ts
│   │       ├── met-service-upstream-unavailable.test.ts
│   │       └── met-service.test.ts
│   ├── tools/
│   │   ├── blank-filters.test.ts
│   │   ├── met-get-object.tool.test.ts
│   │   ├── met-list-departments.tool.test.ts
│   │   ├── met-list-objects.tool.test.ts
│   │   ├── met-open-explorer.app-tool.test.ts
│   │   ├── met-search-collections.tool.test.ts
│   │   ├── mirror-rows.test.ts
│   │   ├── page-limit.test.ts
│   │   └── tools-list-limit.test.ts
│   ├── utils/
│   │   ├── html-entities.test.ts
│   │   └── markdown.test.ts
│   └── format-escaping.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
