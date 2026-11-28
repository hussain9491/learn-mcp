# NOTES

## Run locally

```powershell
cd step-01-hello-world
npm install
npm run dev -- --port 8787 --ip 127.0.0.1
```

MCP endpoint: `http://127.0.0.1:8787/mcp`.

Open Inspector:

```powershell
npx @modelcontextprotocol/inspector
```

Choose **Streamable HTTP**, use `http://127.0.0.1:8787/mcp`, **Connect**, then **List Tools**. No auth. Tools: `greet` (`name` required), `get_time` (`timezone` optional IANA).

## Test and type-check

```powershell
npm test
npm run typecheck
```

`npm test` runs Vitest + Cloudflare Workers pool: 20 concurrent `greet` calls with distinct names. `npm run typecheck` runs `wrangler types && tsc`.

## Deploy

```powershell
npx wrangler login
npx wrangler whoami
npm run typecheck
npm test
npm run deploy
```

`npx wrangler login` opens browser authorization for your Cloudflare account. `npm run deploy` runs `wrangler deploy`.

If Wrangler prints `https://learn-mcp-step-01.<YOUR_WORKERS_SUBDOMAIN>.workers.dev`, clients use:

```text
https://learn-mcp-step-01.<YOUR_WORKERS_SUBDOMAIN>.workers.dev/mcp
```

Custom domain: `https://<YOUR_CUSTOM_DOMAIN>/mcp`. No trailing slash. No auth in this step. No secrets are committed.
