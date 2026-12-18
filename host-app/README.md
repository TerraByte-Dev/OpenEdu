# OpenEdu explainers inside Claude and ChatGPT

An MCP server that puts OpenEdu's interactive explainers (the desktop app's **Ask** answers) inside any
host that supports [MCP Apps](https://github.com/modelcontextprotocol/ext-apps): Claude, ChatGPT,
VS Code, Goose and others.

**The host's model does the writing and the host pays for it.** The tool, `explain`, takes the same typed
fields the desktop app's Ask uses (`src/lib/ask/explainer.ts`): a short answer, steps, words to know, a
check question and one of 7 hands-on templates (steps, compare, timeline, put in order, formula sliders,
sort into groups, worked example, match the words, a quick quiz, flashcards). The server checks them with the same rules (`explainerIssues`). If
something is wrong, it sends the problems back as a tool error so the host's model fixes them and calls
again. A good explainer is drawn by the same code as the desktop app's saved page (`page-html.ts`) in the
host's sandboxed frame. Nothing the model writes runs; a slider's formula goes through `formula.ts`.

No model calls, no storage, no accounts, no telemetry. The page is labelled "Not double-checked", because
the desktop app's second-read check (`check.ts`) needs a model call this server doesn't make.

## Run it

```bash
npm ci
npm run build
npm start          # http://localhost:8787/mcp
```

To try it in Claude, the server must be reachable over HTTPS. Use a tunnel or deploy it, then add it as a
custom connector (Settings › Connectors › Add custom connector). `createHandler` in `src/server.ts` is a
web-standard fetch handler, so it also runs on Cloudflare Workers or any other edge runtime as it is.

## Test

```bash
npm test           # the tool's rules, and the real server through the official MCP client
npm run e2e        # the real view in a sandboxed frame, driven through AppBridge (needs Playwright)
```

`npm run e2e` drags a slider (kinetic energy shows 200,000 J at 20 m/s), sorts animals into groups,
reveals a worked example and clicks a "Go deeper" question, which reaches the chat as the learner's
message. Screenshots go to `dist/`.
