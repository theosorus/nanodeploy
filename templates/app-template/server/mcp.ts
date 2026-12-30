import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { Handler } from "hono";
import { tryGetUser, type User } from "./auth.js";

// Lets Claude use this app: as a connector in a chat, or behind a phone widget.
// Optional. In server/index.ts:
//
//   app.all("/api/mcp", connector("Notes", (server, user) => {
//     server.registerTool("list_notes", {
//       description: "The person's notes, newest first",
//       annotations: { readOnlyHint: true, openWorldHint: false },
//     }, async () => result({ notes: await notesOf(user.id) }));
//   }));
//
// There is no sign-in code here either. The person creates an access key for
// this app on their account page and gives it to Claude, which sends it with
// every call. The gateway checks it and names its owner, so `user` follows the
// same rule as in any route: filter every query on user.id.
export function connector(name: string, register: (server: McpServer, user: User) => void): Handler {
  const handler = createMcpHandler(
    // one server per request: an app that sleeps keeps nothing in memory
    ({ authInfo }) => {
      const server = new McpServer({ name, version: "1.0.0" });
      register(server, authInfo!.extra!.user as User);
      return server;
    },
    { maxRequestBodySize: 256 * 1024, onerror: (err) => console.error("mcp:", err.message) },
  );
  return (c) => {
    // also when the app is switched to public in the dashboard: a visitor has
    // no identity there, and gets nothing
    const user = tryGetUser(c);
    if (!user) return c.json({ error: "this needs an access key" }, 401);
    return handler.fetch(c.req.raw, { authInfo: { token: "", clientId: user.id, scopes: [], extra: { user } } });
  };
}

// What a tool answers: the same object as text for a chat and as data for code.
export const result = (value: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  structuredContent: value,
});
