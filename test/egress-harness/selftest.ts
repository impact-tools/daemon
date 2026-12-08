/**
 * The observer's self-test (`observe.py` runs it before the scenario): Bun, the daemon's runtime, tries every path the
 * observer must see. A name lookup and HTTPS (the DNS sink, then the TLS sink's SNI), TCP to an IPv4 literal on an odd
 * port (only the packet log sees it), UDP, and TCP to an IPv6 literal when the namespace has IPv6. None of them can
 * succeed; the observer fails the run when it saw any of them not.
 */
const attempt = async (what: string, run: () => Promise<unknown>) => {
  const outcome = await run().then(
    () => "answered",
    (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 120),
  )
  console.log(`selftest: ${what}: ${outcome}`)
}

const tcp = (hostname: string, port: number) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no answer in 3 s")), 3000)
    Bun.connect({
      hostname,
      port,
      socket: {
        open: (socket) => {
          clearTimeout(timer)
          socket.end()
          resolve()
        },
        data: () => {},
        error: () => {},
        connectError: (_socket, error) => {
          clearTimeout(timer)
          reject(error)
        },
      },
    }).catch((error: unknown) => {
      clearTimeout(timer)
      reject(error)
    })
  })

await attempt("https://selftest.egress.invalid/", () =>
  fetch("https://selftest.egress.invalid/", { signal: AbortSignal.timeout(5000) }),
)
await attempt("tcp 203.0.113.7:8443", () => tcp("203.0.113.7", 8443))
await attempt("udp 198.51.100.9:9999", async () => {
  const socket = await Bun.udpSocket({})
  socket.send("selftest", 9999, "198.51.100.9")
  await Bun.sleep(200)
  socket.close()
})
if (process.env.EGRESS_IPV6 === "1") await attempt("tcp [2001:db8::7]:8443", () => tcp("2001:db8::7", 8443))
process.exit(0)
export {}
