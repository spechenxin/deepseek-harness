# 积木 · Jimu

Domain-based task orchestration plugin for DeepSeek Harness: split a multi-step task into ordered domains, confirm with the human, then execute domain by domain with hand-off and automatic audit.

- **`jimu/domain-plan`** — registers the `domain_plan` tool: the model decomposes a multi-step task into an ordered domain plan (each domain = scope + acceptance criteria) and submits it for human confirmation; no domain runs before confirmation. The verdict lands as a durable session event `domain/plan`.
- **`jimu/orchestrator`** — takes over on an approved `domain/plan`: spawns one fresh sub-agent per domain (task + current domain scope/acceptance + upstream output hand-off); on domain end, an LLM audits the output against the acceptance criteria (`domain/audit`), passes to the next domain (`domain/progress: passed`), or pauses with a fix request (`domain_resume` tool re-runs the current domain).
- **`jimu/auto-approver`** — headless end-to-end tests only: a machine replier that picks the first question option. **Never mount in production.**

## Install

```sh
# published / git-hosted
dsh plugin --profile web add jimu
dsh plugin --profile web add github:<owner>/<repo>
```

After install, restart `dsh web`. The plugins appear in Settings → Plugins as `jimu-domain` / `jimu-orchestrator`.

## Usage

Give the model a task with dependent steps. It will:

1. call `domain_plan` and wait for your confirmation in the review panel;
2. after approval, the orchestrator spawns per-domain sub-agents with hand-off;
3. each domain is audited; on failure the run pauses and `domain_resume` continues after a fix.

Session events (replayable, auditable): `domain/plan`, `domain/progress`, `domain/audit`.

## Development

```sh
pnpm install   # devDependencies: type sources + typescript
pnpm build     # tsc → lib/
```

Source launch inside the harness monorepo (dev overlay with machine-local paths):

```sh
pnpm dsh web --patch examples/jimu/cordis.yml
```

Headless end-to-end test (with machine approver):

```sh
DEEPSEEK_API_KEY=sk-… pnpm dsh --profile headless --patch examples/jimu/test.cordis.yml "task description"
```

## Listing on the plugin market

The market (dshmarket) only accepts plugins from the curated [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) list:

1. Push this package to your GitHub repository (keep the `dsh.bundle.patch` manifest in `package.json`);
2. Open a PR against [awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) adding one YAML entry under `data/plugins/` (`<owner>__<repo>.yml`, one file per plugin; see README.zh.md for the shape), then regenerate both READMEs with `npm ci && node scripts/generate-readme.mjs`.

It is usually picked up within a day, then installable from Settings → Plugin Market.

## License

MIT
