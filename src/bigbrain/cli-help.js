export function printHelp() {
  console.log(`Usage: bigbrain <command> [options]

Commands:
  init [brain-home] [--name NAME]
  identity [show]
  identity set-name <name>
  about show
  about init
  about set --from <BRAIN.md-or-json>
  brains list
  brains add-local <brain-home> [--handle HANDLE]
  brains add-remote --brain-id ID --name NAME --handle HANDLE --endpoint MCP_URL [--authenticated] [--writable] [--profile-valid]
  brains import-registry --from <registry.json>
  brains remove <brain-id>
  granola decide --from <routing-input.json>
  granola routes list [--state held|failed] [--limit N]
  granola routes approve --source granola --item ID --brain BRAIN_ID [--actor PERSON_SLUG]
  granola routes reject --source granola --item ID [--reason CODE] [--actor PERSON_SLUG]
  granola routes retry --source granola --item ID [--actor PERSON_SLUG]
  sync [--no-ai|--batch|--status]
  list [--type TYPE]
  get <slug>
  put <slug> [--expected-revision HASH]           (reads markdown from stdin)
  search <query> [--limit N] [--mode conservative|balanced|tokenmax] [--explain]
  search modes [--json]
  query <question>    (deprecated retrieval-only alias; use search)
  links <slug>
  backlinks <slug>
  recent [--since 24h] [--until ISO]
  health
  migrate <source-dir>
  migrate timeline [--dry-run|--apply] [--limit N] [--path SLUG] [--type TYPE]
  db doctor
  db export-state <file>
  db import-state <file> [--dry-run|--apply]
  db migrate sqlite-to-postgres [--dry-run|--replace TOKEN]
  schema
  file <path-or-description>
  tasks [--assignee people/name]
  comprehension setup
  comprehension set-guidance <text>
  comprehension recent [--limit N]
  comprehension show <page-slug> [--limit N]
  members [--status active|inactive|invited]
  members ensure-local-owner <people/slug> [--name NAME] [--email EMAIL]
  members add <email> <people/slug> [--name NAME] [--role owner|admin|editor|read-only|custom-role] [--status active|inactive|invited]
  events status
  events rss-status [--listener ID] [--limit N]
  events rss-backfill <listener-id> --item-id STABLE_ID [--item-id STABLE_ID ...] [--dry-run|--apply] [--max-items N]
  events listeners
  events trace <delivery-id>
  events inbox [--state STATE] [--thread-status STATUS] [--listener ID] [--limit N]
  events drain [--limit N] [--type TYPE]
  events configure <listener-id> [--event-type-path PATH] [--event-type TYPE ...] [--prompt-field FIELD ...] [--prompt-omit-field FIELD ...] [--model MODEL] [--reasoning-effort EFFORT] [--chat-title TITLE]
  events listener-upsert --from <listener.json>
  events subscription-upsert --from <subscription.json>
  events pause|resume|remove <listener-id>
  events retry|discard|quarantine <delivery-id> [--reason TEXT]
  eval retrieval [--mode conservative|balanced|tokenmax] [--arm ARM] [--ranking-policy POLICY] [--limit N] [--cases PATH] [--private] [--redact] [--no-ai]
  eval export [--cases PATH] [--mode MODE] [--arm ARM] [--limit N] [--redact] [--no-ai]
  eval replay --against baseline.ndjson [--mode MODE] [--arm ARM] [--limit N] [--no-ai]
  eval compare [--cases PATH] [--modes MODES | --arms ARMS | --policies POLICIES] [--reference-policy POLICY] [--arm ARM] [--mode MODE] [--markdown] [--no-ai]
  dashboard [--host HOST] [--port N]
  mcp [--host HOST] [--port N]
  connect codex <service-url> [--name NAME] [--auth oauth|token] [--token-stdin]
  update --check [--channel stable|beta] [--require-signed-tags]
  update --apply [--channel stable|beta] [--allow-major] [--require-signed-tags]

Global options:
  --brain-home <path>
  --config <path>
  --json
  --version, -v
`);
}
