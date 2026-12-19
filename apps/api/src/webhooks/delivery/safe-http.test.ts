import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DELIVERY_TIMEOUT_MS, MAX_RESPONSE_BYTES, SafeHttpClient, type ResolveHost, type WebhookRequest } from "./safe-http.js";

/**
 * The delivery HTTP client against real local servers. Local servers are loopback, which the client refuses by design,
 * so the tests that need to reach one use `allowPrivateTargets` (the development flag); the ones about refusing use
 * the default and check that the server was never touched.
 */

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

let server: Server;
let port: number;
const seen: Seen[] = [];
let respond: (req: IncomingMessage, res: import("node:http").ServerResponse) => void = (_req, res) => res.writeHead(200).end();

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      respond(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const reset = (handler?: typeof respond): void => {
  seen.length = 0;
  respond = handler ?? ((_req, res) => res.writeHead(200).end());
};
const request = (url: string, body = '{"id":"evt_1"}'): WebhookRequest => ({
  url,
  body,
  headers: { "Content-Type": "application/json", "MuxPay-Event-Id": "evt_1" },
});
const dev = (extra: Partial<ConstructorParameters<typeof SafeHttpClient>[0]> = {}): SafeHttpClient =>
  new SafeHttpClient({ allowPrivateTargets: true, ...extra });
const resolvesTo =
  (...addresses: string[]): ResolveHost =>
  () =>
    Promise.resolve(addresses);

describe("the limits (webhook-security.md)", () => {
  it("answers within 10 seconds and reads at most 64 KB of the answer", () => {
    expect(DELIVERY_TIMEOUT_MS).toBe(10_000);
    expect(MAX_RESPONSE_BYTES).toBe(64 * 1024);
  });
});

describe("what the client sends", () => {
  it("posts the exact body with the given headers and reports the status", async () => {
    reset((_req, res) => res.writeHead(204).end());
    const result = await dev().post(request(`http://127.0.0.1:${port}/hooks/a?x=1`, '{"a":"é"}'));

    expect(result).toMatchObject({ kind: "response", status: 204 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/hooks/a?x=1", body: '{"a":"é"}' });
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
    expect(seen[0]?.headers["muxpay-event-id"]).toBe("evt_1");
    // Bytes, not characters: the signature is over the bytes.
    expect(seen[0]?.headers["content-length"]).toBe(String(Buffer.byteLength('{"a":"é"}')));
  });

  it("reports the duration it measured", async () => {
    reset();
    let now = 1_000;
    const result = await dev({ clock: () => (now += 7) }).post(request(`http://127.0.0.1:${port}/`));
    expect(result.durationMs).toBe(7);
  });

  it("reports a non-2xx status as an answer, not as a failure", async () => {
    reset((_req, res) => res.writeHead(500).end("boom"));
    expect(await dev().post(request(`http://127.0.0.1:${port}/`))).toMatchObject({ kind: "response", status: 500 });
  });
});

describe("addresses it refuses (SSRF, T-11)", () => {
  const blocked = (result: Awaited<ReturnType<SafeHttpClient["post"]>>): boolean => result.kind === "failure" && result.reason === "blocked_address";

  it("refuses an IPv4 loopback literal and never connects", async () => {
    reset();
    const result = await new SafeHttpClient({ allowPrivateTargets: false }).post(request(`https://127.0.0.1:${port}/`));
    expect(blocked(result)).toBe(true);
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["private 10/8", "10.0.0.5"],
    ["private 172.16/12", "172.16.0.1"],
    ["private 192.168/16", "192.168.1.1"],
    ["link-local and cloud metadata", "169.254.169.254"],
    ["carrier-grade NAT", "100.64.0.1"],
    ["this network", "0.0.0.0"],
    ["IPv6 loopback", "[::1]"],
    ["IPv6 unique local", "[fd00::1]"],
    ["IPv6 link-local", "[fe80::1]"],
    ["IPv4-mapped IPv6 loopback", "[::ffff:127.0.0.1]"],
  ])("refuses %s as a literal", async (_name, host) => {
    const result = await new SafeHttpClient({ allowPrivateTargets: false, resolve: () => Promise.reject(new Error("must not resolve a literal")) }).post(
      request(`https://${host}/`),
    );
    expect(blocked(result)).toBe(true);
  });

  it("refuses localhost and names under it without asking the resolver", async () => {
    for (const host of ["localhost", "LOCALHOST", "localhost.", "api.localhost"]) {
      const result = await new SafeHttpClient({ allowPrivateTargets: false, resolve: () => Promise.reject(new Error("must not resolve")) }).post(
        request(`https://${host}/`),
      );
      expect(blocked(result), host).toBe(true);
    }
  });

  it("refuses a public-looking name that resolves to a private address", async () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "::1", "fd12::1"]) {
      const result = await new SafeHttpClient({ allowPrivateTargets: false, resolve: resolvesTo(address) }).post(request("https://hooks.example.test/"));
      expect(blocked(result), address).toBe(true);
    }
  });

  it("refuses when any one of several resolved addresses is private", async () => {
    const result = await new SafeHttpClient({ allowPrivateTargets: false, resolve: resolvesTo("93.184.216.34", "10.0.0.1") }).post(
      request("https://hooks.example.test/"),
    );
    expect(blocked(result)).toBe(true);
    const reversed = await new SafeHttpClient({ allowPrivateTargets: false, resolve: resolvesTo("10.0.0.1", "93.184.216.34") }).post(
      request("https://hooks.example.test/"),
    );
    expect(blocked(reversed)).toBe(true);
  });

  it("does not name the address it refused", async () => {
    const result = await new SafeHttpClient({ allowPrivateTargets: false, resolve: resolvesTo("10.9.8.7") }).post(request("https://hooks.example.test/"));
    expect(JSON.stringify(result)).not.toContain("10.9.8.7");
  });

  it("refuses http, even to a public address", async () => {
    const result = await new SafeHttpClient({ allowPrivateTargets: false, resolve: resolvesTo("93.184.216.34") }).post(request("http://hooks.example.test/"));
    expect(result).toMatchObject({ kind: "failure", reason: "invalid_url", message: "the endpoint URL must use https" });
  });

  it("refuses other schemes and text that is not a URL", async () => {
    for (const url of ["ftp://hooks.example.test/", "file:///etc/passwd", "gopher://hooks.example.test/", "not a url", ""]) {
      expect(await dev().post(request(url)), url).toMatchObject({ kind: "failure", reason: "invalid_url" });
    }
  });

  it("fails clearly when the name does not resolve, or resolves to nothing", async () => {
    const down = new SafeHttpClient({ allowPrivateTargets: false, resolve: () => Promise.reject(new Error("ENOTFOUND")) });
    expect(await down.post(request("https://hooks.example.test/"))).toMatchObject({ kind: "failure", reason: "dns_failed" });
    const empty = new SafeHttpClient({ allowPrivateTargets: false, resolve: resolvesTo() });
    expect(await empty.post(request("https://hooks.example.test/"))).toMatchObject({ kind: "failure", reason: "dns_failed" });
  });

  it("gives up on a name lookup that never answers", async () => {
    const stuck = new SafeHttpClient({ allowPrivateTargets: false, timeoutMs: 50, resolve: () => new Promise<never>(() => undefined) });
    expect(await stuck.post(request("https://hooks.example.test/"))).toMatchObject({ kind: "failure", reason: "dns_failed" });
  });
});

describe("development mode (WEBHOOK_ALLOW_PRIVATE_TARGETS)", () => {
  it("lets http and loopback through", async () => {
    reset();
    expect(await dev().post(request(`http://127.0.0.1:${port}/`))).toMatchObject({ kind: "response", status: 200 });
    expect(await dev().post(request(`http://localhost:${port}/`))).toMatchObject({ kind: "response", status: 200 });
    expect(seen).toHaveLength(2);
  });
});

describe("where the connection goes", () => {
  it("connects to the address it checked, not to a second lookup of the name", async () => {
    reset();
    let lookups = 0;
    // The name resolves once to loopback (allowed here by the dev flag). If the client resolved again at connect
    // time, the unresolvable `.invalid` name would fail; it connects because the checked address is pinned.
    const client = dev({
      resolve: () => {
        lookups++;
        return Promise.resolve(["127.0.0.1"]);
      },
    });
    const result = await client.post(request(`http://rebind.invalid:${port}/x`));
    expect(result).toMatchObject({ kind: "response", status: 200 });
    expect(lookups).toBe(1);
    expect(seen[0]?.headers["host"]).toBe(`rebind.invalid:${port}`);
  });

  it("tries the next checked address when the first does not connect", async () => {
    reset();
    // Nothing listens on ::1 (and the machine may have no IPv6 at all), the server is on 127.0.0.1.
    const result = await dev({ resolve: resolvesTo("::1", "127.0.0.1") }).post(request(`http://multi.invalid:${port}/`));
    expect(result).toMatchObject({ kind: "response", status: 200 });
    expect(seen).toHaveLength(1);
  });
});

describe("redirects, time and size", () => {
  it("does not follow a redirect: the 3xx is the answer and the target is never asked", async () => {
    reset((req, res) => {
      if (req.url === "/start") res.writeHead(302, { Location: `http://127.0.0.1:${port}/target` }).end();
      else res.writeHead(200).end();
    });
    const result = await dev().post(request(`http://127.0.0.1:${port}/start`));
    expect(result).toMatchObject({ kind: "response", status: 302 });
    expect(seen.map((s) => s.url)).toEqual(["/start"]);
  });

  it("does not follow a redirect to a private address either", async () => {
    reset((_req, res) => res.writeHead(307, { Location: "http://169.254.169.254/latest/meta-data/" }).end());
    expect(await dev().post(request(`http://127.0.0.1:${port}/`))).toMatchObject({ kind: "response", status: 307 });
    expect(seen).toHaveLength(1);
  });

  it("gives up when no answer comes in time", async () => {
    reset(() => undefined);
    const started = Date.now();
    const result = await dev({ timeoutMs: 150 }).post(request(`http://127.0.0.1:${port}/`));
    expect(result).toMatchObject({ kind: "failure", reason: "timeout", message: "no answer within 0.15 s" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("keeps a status it already has when the body is slow", async () => {
    reset((_req, res) => {
      res.writeHead(200);
      res.write("start");
    });
    expect(await dev({ timeoutMs: 150 }).post(request(`http://127.0.0.1:${port}/`))).toMatchObject({ kind: "response", status: 200 });
  });

  it("stops reading a huge body and keeps the status", async () => {
    let sent = 0;
    reset((_req, res) => {
      res.writeHead(200);
      const chunk = Buffer.alloc(16 * 1024, 97);
      const write = (): void => {
        while (sent < 50 * 1024 * 1024) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once("drain", write);
            return;
          }
        }
        res.end();
      };
      write();
    });
    const result = await dev({ maxResponseBytes: 64 * 1024 }).post(request(`http://127.0.0.1:${port}/`));
    expect(result).toMatchObject({ kind: "response", status: 200 });
    // It read about the cap and the server was cut off long before 50 MB (socket buffers explain the margin).
    expect(sent).toBeLessThan(8 * 1024 * 1024);
  });

  it("closes the connection when it gives up", async () => {
    let closed = false;
    reset((req) => {
      req.socket.on("close", () => {
        closed = true;
      });
    });
    expect(await dev({ timeoutMs: 100 }).post(request(`http://127.0.0.1:${port}/`))).toMatchObject({ reason: "timeout" });
    const deadline = Date.now() + 2000;
    while (!closed && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closed).toBe(true);
  });

  it("leaves no timer running once it has an answer", async () => {
    reset();
    const timers = (): number => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    const before = timers();
    // A name, so that the lookup deadline is armed as well as the one of the request.
    await dev({ timeoutMs: 60_000, resolve: resolvesTo("127.0.0.1") }).post(request(`http://timers.invalid:${port}/`));
    expect(timers()).toBeLessThanOrEqual(before);
  });

  it("reports a refused connection, with its code and no address", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const result = await dev().post(request(`http://127.0.0.1:${closedPort}/`));
    expect(result).toMatchObject({ kind: "failure", reason: "connection_failed", message: "the connection failed (ECONNREFUSED)" });
  });

  it("reports a connection closed before any answer", async () => {
    reset((req) => req.socket.destroy());
    expect(await dev().post(request(`http://127.0.0.1:${port}/`))).toMatchObject({ kind: "failure", reason: "connection_failed" });
  });
});

/**
 * TLS: the certificate is checked against the host name, and a certificate nobody trusts is a failure with its own reason.
 * The certificate is made here, with openssl, into a directory that is removed afterwards: no key is kept in the repository.
 */
const hasOpenssl = ((): boolean => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasOpenssl)("an https endpoint whose certificate is not trusted", () => {
  let dir: string;
  let tls: HttpsServer;
  let tlsPort: number;
  let reached = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "muxpay-tls-"));
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
        "-days",
        "1",
        "-subj",
        "/CN=hooks.example.test",
        "-addext",
        "subjectAltName=DNS:hooks.example.test",
      ],
      { stdio: "ignore" },
    );
    tls = createHttpsServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) }, (_req, res) => {
      reached++;
      res.writeHead(200).end();
    });
    await new Promise<void>((resolve) => tls.listen(0, "127.0.0.1", resolve));
    tlsPort = (tls.address() as AddressInfo).port;
  });
  afterAll(async () => {
    tls.closeAllConnections();
    await new Promise<void>((resolve) => tls.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("is a TLS failure, and the request is never answered", async () => {
    const result = await dev({ resolve: resolvesTo("127.0.0.1") }).post(request(`https://hooks.example.test:${tlsPort}/`));
    expect(result).toMatchObject({ kind: "failure", reason: "tls_failed" });
    expect(result.kind === "failure" && result.message).toMatch(/^the TLS handshake failed \(/);
    expect(reached).toBe(0);
  });
});
