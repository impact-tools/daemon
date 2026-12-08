/**
 * A child process for the restart test: boots the engine and the server on `<dataDir>`, starts a long turn in
 * `<project>`, prints `{"sessionId": …}` once the answer is streaming, and waits to be killed (SIGKILL: a crash, no
 * shutdown). The throwaway test key comes on stdin.
 *
 *   bun test/engine-host.ts <dataDir> <project> <inferenceBaseUrl>
 */
import { Effect, Stream } from "effect"
import { firstLine } from "../src/key.ts"
import { boot } from "./code-harness.ts"

const [dataDir, project, inferenceBaseUrl] = process.argv.slice(2) as [string, string, string]
const key = await firstLine()
const { engine, server } = await boot({ dataDir, roots: [project], inferenceBaseUrl, key })
const session = await Effect.runPromise(engine.createSession({ directory: project, mode: "ask" }))
await Effect.runPromise(
  engine.prompt({ sessionId: session.id, messageId: "msg_hostlong", text: "[S-long] stream", files: [] }),
)
await Effect.runPromise(
  server.hub.events(session.id, null).pipe(
    Stream.filter((envelope) => envelope.event._tag === "TextDelta"),
    Stream.take(5),
    Stream.runDrain,
  ),
)
console.log(JSON.stringify({ sessionId: session.id }))
await new Promise(() => undefined)
