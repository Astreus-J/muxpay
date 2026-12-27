import { execFileSync, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signWebhook } from "@muxpay/shared";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const distDir = path.join(packageDir, "dist");
const runNode = (file: string): string => execFileSync(process.execPath, [path.join(packageDir, "examples", file)], { encoding: "utf8" });

function jsFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".js"))
    .map((file) => path.join(dir, file));
}

function specifiersOf(file: string): string[] {
  return [...readFileSync(file, "utf8").matchAll(/(?:\bfrom\s+|\brequire\(|\bimport\()\s*["']([^"']+)["']/g)].map((match) => match[1] ?? "");
}

// Acceptance criteria of K-01 run against the real build, as a consumer would load it.
describe("built package", { timeout: 120_000 }, () => {
  beforeAll(() => {
    execFileSync("npm", ["run", "build", "-w", "@muxpay/sdk"], { cwd: path.join(packageDir, "../.."), stdio: "ignore", shell: process.platform === "win32" });
  }, 120_000);

  it("is imported by a sample ES module", () => {
    expect(runNode("esm.mjs")).toBe("esm: RateLimitError rate_limited retryAfter=2\n");
  });

  it("is required by a sample CommonJS script", () => {
    expect(runNode("cjs.cjs")).toBe("cjs: NotFoundError not_found\n");
  });

  it("marks the CommonJS build as CommonJS", () => {
    expect(JSON.parse(readFileSync(path.join(distDir, "cjs", "package.json"), "utf8"))).toEqual({ type: "commonjs" });
  });

  it("is imported and required through the stellar subpath", () => {
    expect(runNode("stellar.mjs")).toBe("stellar-esm: ops=1 unsigned=0\n");
    expect(runNode("stellar.cjs")).toBe("stellar-cjs: ops=1 unsigned=0\n");
  });

  it("keeps runtime dependencies out of the root and declares only the optional stellar peer", () => {
    const manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).not.toHaveProperty("dependencies");
    expect(manifest).not.toHaveProperty("optionalDependencies");
    expect(manifest.peerDependencies).toEqual({ "@stellar/stellar-sdk": ">=17.3.0" });
    expect(manifest.peerDependenciesMeta).toEqual({ "@stellar/stellar-sdk": { optional: true } });
  });

  it("keeps the root entry self-contained, allows only @stellar/stellar-sdk inside the stellar subpath and only node:crypto inside the webhooks one", () => {
    const relative = (file: string): string => path.relative(distDir, file).replaceAll("\\", "/");
    const built = jsFiles(distDir).map((file) => ({
      subpath: relative(file).includes("/stellar/"),
      webhooks: relative(file).includes("/webhooks/"),
      specifiers: specifiersOf(file),
    }));
    const root = built.filter((file) => !file.subpath && !file.webhooks);
    const stellar = built.filter((file) => file.subpath);
    const webhooks = built.filter((file) => file.webhooks);
    expect(webhooks.length).toBeGreaterThan(0);
    for (const file of webhooks) for (const specifier of file.specifiers) expect(specifier).toMatch(/^(\.\.?\/|node:crypto$)/);

    expect(root.flatMap((file) => file.specifiers).length).toBeGreaterThan(0);
    expect(stellar.length).toBeGreaterThan(0);
    for (const file of root) for (const specifier of file.specifiers) expect(specifier).toMatch(/^\.\.?\//);
    for (const file of stellar) for (const specifier of file.specifiers) expect(specifier).toMatch(/^(\.\.?\/|@stellar\/stellar-sdk$)/);
  });

  it("ships type declarations for both builds", () => {
    for (const build of ["esm", "cjs"]) {
      expect(readFileSync(path.join(distDir, build, "index.d.ts"), "utf8")).toContain("MuxPayError");
      expect(readFileSync(path.join(distDir, build, "stellar", "index.d.ts"), "utf8")).toContain("buildSacTransfer");
      expect(readFileSync(path.join(distDir, build, "webhooks", "index.d.ts"), "utf8")).toContain("verifyWebhook");
    }
  });

  it("ships declaration files that need neither @muxpay/shared (never published) nor Zod", () => {
    for (const build of ["esm", "cjs"]) {
      const declarations = readdirSync(path.join(distDir, build), { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".d.ts"));
      expect(declarations).toContain("shared-types.d.ts");
      for (const file of declarations) {
        const text = readFileSync(path.join(distDir, build, file), "utf8");
        expect({
          file,
          specifiers: [...text.matchAll(/\bfrom\s+"([^"]+)"/g)]
            .map((match) => match[1])
            .filter((s) => s === "@muxpay/shared" || s === "zod" || s?.startsWith("zod/")),
        }).toEqual({ file, specifiers: [] });
      }
      const types = readFileSync(path.join(distDir, build, "shared-types.d.ts"), "utf8");
      expect(types).not.toMatch(/\bz\.|from "zod/);
      expect(types).toContain("export type Customer =");
    }
  });

  it("verifies a webhook through the webhooks subpath, imported and required", () => {
    const run = (flags: string[], code: string): string =>
      execFileSync(process.execPath, [...flags, "--eval", code], { cwd: packageDir, encoding: "utf8" }).trim();
    const body = JSON.stringify({ id: "evt_1", type: "payment.confirmed", api_version: "v1", created_at: "2026-12-25T12:00:00.000Z", data: {} });
    const header = signWebhook(body, "whsec_x", Math.floor(Date.now() / 1000));
    const check = `const event = verify(${JSON.stringify(body)}, ${JSON.stringify(header)}, "whsec_x"); process.stdout.write(event.id);`;
    expect(run(["--input-type=module"], `import { verifyWebhook as verify } from "@muxpay/sdk/webhooks"; ${check}`)).toBe("evt_1");
    expect(run([], `const { verifyWebhook: verify } = require("@muxpay/sdk/webhooks"); ${check}`)).toBe("evt_1");
  });
});

interface Running {
  readonly server: Server;
  readonly url: string;
  readonly requests: string[];
}

function listen(handler: (request: IncomingMessage, response: ServerResponse, requests: string[]) => void): Promise<Running> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    handler(request, response, requests);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests }));
  });
}

function runExample(file: string, env: Record<string, string | undefined>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(packageDir, "examples", file)], { env: { PATH: process.env["PATH"], ...env } });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

const CUSTOMER = {
  id: "0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e01",
  externalId: "quickstart-alice",
  name: "Alice",
  metadata: {},
  createdAt: "2026-12-25T12:00:00.000Z",
};
const send = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(body));
};

// The runnable examples of docs/sdk/quickstart.md, against the built package and a small stand-in for the API.
describe("quickstart examples", { timeout: 120_000 }, () => {
  const servers: Server[] = [];
  const children: ReturnType<typeof spawn>[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    for (const child of children.splice(0)) child.kill();
  });

  it("quickstart.mjs creates the customer, finds it again on a second run, and reads balances and payments", async () => {
    let created = false;
    const api = await listen((request, response) => {
      const url = request.url ?? "";
      if (request.method === "POST" && url === "/v1/customers") {
        if (created) return send(response, 409, { type: "about:blank", title: "Conflict", status: 409, code: "conflict" });
        created = true;
        return send(response, 201, CUSTOMER);
      }
      if (url.startsWith("/v1/customers?")) return send(response, 200, { data: [CUSTOMER], nextCursor: null });
      if (url.endsWith("/balances")) return send(response, 200, { customerId: CUSTOMER.id, balances: [{ assetId: "asset-1", amount: "250000000" }] });
      if (url.startsWith("/v1/payments")) return send(response, 200, { data: [], nextCursor: null });
      return send(response, 404, { type: "about:blank", title: "Not found", status: 404, code: "not_found" });
    });
    servers.push(api.server);
    const env = { MUXPAY_API_URL: api.url, MUXPAY_API_KEY: "mpk_example_key_that_is_not_real" };

    const first = await runExample("quickstart.mjs", env);
    expect(first.err).toBe("");
    expect(first.code).toBe(0);
    expect(first.out).toContain(`created customer ${CUSTOMER.id}`);
    expect(first.out).toContain("no MUXPAY_VAULT_ID: skipping the destination");
    expect(first.out).toContain("balances: 250000000 of asset asset-1");
    expect(first.out).toContain("0 payment(s)");
    expect(first.out).toContain("unknown customer: NotFoundError not_found");

    const second = await runExample("quickstart.mjs", env);
    expect(second.code).toBe(0);
    expect(second.out).toContain(`found customer ${CUSTOMER.id}`);
    expect(first.out + second.out).not.toContain("mpk_example");
  });

  it("quickstart.mjs gives the customer a W address when a vault is named", async () => {
    const api = await listen((request, response) => {
      const url = request.url ?? "";
      if (request.method === "POST" && url === "/v1/customers") return send(response, 201, CUSTOMER);
      if (request.method === "POST" && url === "/v1/destinations") {
        return send(response, 201, {
          id: "d1",
          customerId: CUSTOMER.id,
          vaultId: "v1",
          muxId: "7",
          wAddress: "WEXAMPLE",
          label: "quickstart",
          createdAt: CUSTOMER.createdAt,
        });
      }
      if (url.endsWith("/balances")) return send(response, 200, { customerId: CUSTOMER.id, balances: [] });
      if (url.startsWith("/v1/payments")) return send(response, 200, { data: [], nextCursor: null });
      return send(response, 404, { type: "about:blank", title: "Not found", status: 404, code: "not_found" });
    });
    servers.push(api.server);
    const run = await runExample("quickstart.mjs", { MUXPAY_API_URL: api.url, MUXPAY_API_KEY: "mpk_example_key_that_is_not_real", MUXPAY_VAULT_ID: "v1" });
    expect(run.out).toContain("destination WEXAMPLE (mux id 7)");
    expect(run.out).toContain("balances: none yet");
  });

  it("quickstart.mjs says what is missing when there is no key", async () => {
    const run = await runExample("quickstart.mjs", {});
    expect(run.code).toBe(1);
    expect(run.err).toContain("MUXPAY_API_KEY");
  });

  it("webhook-receiver.mjs accepts a signed delivery, refuses a changed body and a wrong secret, and says why", async () => {
    const child = spawn(process.execPath, [path.join(packageDir, "examples", "webhook-receiver.mjs")], {
      env: { PATH: process.env["PATH"], MUXPAY_WEBHOOK_SECRET: "whsec_example_not_real", PORT: "0" },
    });
    children.push(child);
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const url = await new Promise<string>((resolve) => {
      child.stdout.on("data", () => {
        const match = /listening on (http:\/\/\S+)/.exec(out);
        if (match?.[1] !== undefined) resolve(match[1]);
      });
    });

    const now = Math.floor(Date.now() / 1000);
    const event = JSON.stringify({
      id: "evt_demo1",
      type: "payment.confirmed",
      api_version: "v1",
      created_at: "2026-12-25T12:00:00.000Z",
      data: { amount: "250000000", from: "GFROM", txHash: "ab".repeat(32) },
    });
    const post = (body: string, header: string): Promise<number> =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json", "muxpay-signature": header }, body }).then((response) => response.status);

    expect(await post(event, signWebhook(event, "whsec_example_not_real", now))).toBe(200);
    expect(await post(`${event} `, signWebhook(event, "whsec_example_not_real", now))).toBe(400);
    expect(await post(event, signWebhook(event, "whsec_another_secret", now))).toBe(400);
    expect(await post(event, signWebhook(event, "whsec_example_not_real", now - 3600))).toBe(400);
    expect(await post("not json", signWebhook("not json", "whsec_example_not_real", now))).toBe(400);

    expect(out).toContain(`ACCEPTED evt_demo1 payment.confirmed 250000000 from GFROM (tx ${"ab".repeat(32)})`);
    expect(out.match(/REJECTED no_matching_signature/g)).toHaveLength(2);
    expect(out).toContain("REJECTED timestamp_out_of_tolerance");
    expect(out).toContain("REJECTED not_an_event");
    expect(out).not.toContain("whsec_");
  });

  it("webhook-test-delivery.mjs is accepted by the receiver, and refused when it tampers with the body", async () => {
    const child = spawn(process.execPath, [path.join(packageDir, "examples", "webhook-receiver.mjs")], {
      env: { PATH: process.env["PATH"], MUXPAY_WEBHOOK_SECRET: "whsec_example_not_real", PORT: "0" },
    });
    children.push(child);
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const url = await new Promise<string>((resolve) => {
      child.stdout.on("data", () => {
        const match = /listening on (http:\/\/\S+)/.exec(out);
        if (match?.[1] !== undefined) resolve(match[1]);
      });
    });
    const env = { MUXPAY_WEBHOOK_SECRET: "whsec_example_not_real" };
    const run = (file: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> =>
      new Promise((resolve) => {
        const sender = spawn(process.execPath, [path.join(packageDir, "examples", file), ...args], { env: { PATH: process.env["PATH"], ...env } });
        let stdout = "";
        let stderr = "";
        sender.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
        sender.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
        sender.on("close", (code) => resolve({ code, out: stdout, err: stderr }));
      });

    expect((await run("webhook-test-delivery.mjs", [url])).out).toBe("signed delivery: the receiver answered 200\n");
    expect((await run("webhook-test-delivery.mjs", [url, "--tamper"])).out).toBe("tampered delivery: the receiver answered 400\n");
    expect(out).toContain("ACCEPTED evt_sample_");
    expect(out).toContain("REJECTED no_matching_signature");
  });

  it("webhook-test-delivery.mjs says what is missing when there is no secret", async () => {
    const run = await runExample("webhook-test-delivery.mjs", {});
    expect(run.code).toBe(1);
    expect(run.err).toContain("MUXPAY_WEBHOOK_SECRET");
  });

  it("webhook-receiver.mjs says what is missing when there is no secret", async () => {
    const run = await runExample("webhook-receiver.mjs", {});
    expect(run.code).toBe(1);
    expect(run.err).toContain("MUXPAY_WEBHOOK_SECRET");
  });
});
