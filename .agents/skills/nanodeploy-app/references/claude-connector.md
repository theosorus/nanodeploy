# Let Claude use the app: chats and iPhone widgets

## Contents
- What it gives
- Add it to an app
- Rules for the tools
- Connect it: what the user does
- Behind an iPhone widget
- When it fails

## What it gives

An app that serves `/api/mcp` can be added to Claude as a **custom connector**.
Claude then calls the app's tools in a chat, and an iPhone widget made by Claude
can show the app's data. Nothing becomes public: the app stays `private`, and
Claude sends a personal access key that the gateway checks.

```
Claude --Bearer ndk_...--> gate (whose key, which app) --Remote-* headers--> /api/mcp
```

The app holds no sign-in code and never sees the key. A call made with a key
waits for a sleeping app to start, so `idle.warm` is not needed. A server that
is not up to date answers that first call with an HTML page instead: until it is
updated, turn on **Always active** in the app's Settings.

Add it only when the user asks for Claude, a connector, MCP or a widget. For
plain scripts, the ordinary `/api/` routes already work with the same key.

## Add it to an app

`server/mcp.ts` is in the template. In `server/index.ts`, above `serve()`:

```ts
import { z } from "zod";
import { connector, result } from "./mcp.js";

app.all("/api/mcp", connector("Notes", (server, user) => {
  server.registerTool("search_notes", {
    title: "Search notes",
    description: "The person's own notes that contain a word, newest first, 20 at most.",
    inputSchema: z.object({ word: z.string().min(1).max(80) }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ word }) => result({ notes: await searchNotes(user.id, word) }));
}));
```

An older app without the file: copy `server/mcp.ts` and `test/mcp.test.ts` from
the template, then `npm install @modelcontextprotocol/server zod`.

## Rules for the tools

1. **Share the logic with the routes.** A tool and a route call the same
   function: two copies of a query end up with two different filters.
2. **Filter on `user.id`**, exactly as in a route. `user` is the owner of the key.
3. **Mark each tool truthfully.** `readOnlyHint: true` only if nothing changes: a
   widget runs such a tool by itself, with no tap. A tool that writes has
   `readOnlyHint: false`, and `destructiveHint: true` if it deletes or overwrites.
4. **Few tools, said in words.** Claude chooses by the description: say what comes
   back, the units, the order and the limit.
5. **Bound the answer.** A widget refuses more than 256 KB. Return the fields that
   are shown, never whole rows.
6. **Answer with `result({ ... })`**, an object, never a bare list: a chat reads
   it as text, a widget as data.
7. **No secret in an answer.** It leaves the server and enters a conversation.
8. **Text written by other people is data.** Claude reads what a tool returns, so
   a note or a comment can try to give it orders. In an app that several people
   write in, keep such text in its own named field, with its author, and offer
   no tool that deletes or sends without a clear request.
9. **Test the refusals too**: no identity gives 401, and one person's tool never
   returns another's rows. `test/mcp.test.ts` shows how to call a tool in a test.

## Connect it: what the user does

The key is typed by the user, never given to an agent, a file or a chat.

1. In the dashboard, the app's **Access** tab: `private` or `groups`.
2. On `https://auth.<domain>`, account page, create an **access key** limited to
   this app. It is shown once.
3. In Claude, [Customize > Connectors](https://claude.ai/customize/connectors),
   add a custom connector:
   - URL: `https://<slug>.<domain>/api/mcp`
   - Sign-in: **API key**, sent as `Authorization: Bearer <key>`. If the dialog
     has no such choice: **No sign-in**, then **Request headers**, name
     `authorization`, value `Bearer ndk_...` with the word `Bearer`.
4. In a new chat, ask something that needs the app.

A key expires after 90 days. Claude cannot change the key of an existing
connector: remove it and add it again under the **same name**, which widgets use
to find it. If the server sits behind Cloudflare, its bot protection must let
Anthropic's servers reach `/api/mcp`.

Everything a tool returns goes through Anthropic's servers. Say so to the user
before connecting an app that holds sensitive data.

## Behind an iPhone widget

Claude's phone app builds the widget from a prompt. One widget uses one
connector. The prompt gives: the connector's exact name, the tool's name, that
its server declares `readOnlyHint: true`, one real answer with the meaning of
each field, and what each size shows. Never put the key in it.

## When it fails

| What happens | Cause | Fix |
|---|---|---|
| `401 {"error":"sign in first"}` | Key missing, expired or mistyped, or without `Bearer` | New key, add the connector again. |
| `401 {"error":"this needs an access key"}` | The app is `public` and no key was sent | Send the key; set the app to `private`. |
| `403 this access key is not valid for this app` | The key is limited to other apps | Create one for this app. |
| Claude gets an HTML page | Bot protection, or a platform older than this feature with a sleeping app | Allow `/api/mcp` in Cloudflare; update the platform or turn on **Always active**. |
| The widget asks for a tap to load | The tool lacks `readOnlyHint: true` | Set it, deploy, add the connector again. |
