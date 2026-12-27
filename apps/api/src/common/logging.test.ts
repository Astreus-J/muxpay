import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger, PinoLoggerService } from "./logging.js";
import { requestContext } from "./request-context.js";

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  return { stream, lines, text: () => lines.join("") };
}

describe("logger redaction", () => {
  it.each([
    ["authorization header", { req: { headers: { authorization: "Bearer mpk_live_TOPSECRET" } } }],
    ["x-api-key header", { req: { headers: { "x-api-key": "mpk_live_TOPSECRET" } } }],
    ["cookie header", { req: { headers: { cookie: "session=TOPSECRET" } } }],
    ["top-level authorization", { authorization: "Bearer TOPSECRET" }],
    ["webhook signing secret", { endpoint: { signingSecret: "whsec_TOPSECRET" } }],
    ["password in a body", { body: { password: "TOPSECRET" } }],
  ])("redacts %s", (_name, payload) => {
    const out = capture();
    createLogger("info", out.stream).info(payload, "x");
    expect(out.text()).not.toContain("TOPSECRET");
    expect(out.text()).toContain("[REDACTED]");
  });

  it("keeps ordinary fields", () => {
    const out = capture();
    createLogger("info", out.stream).info({ req: { method: "GET", path: "/v1/payments" } }, "x");
    expect(out.text()).toContain("/v1/payments");
  });
});

describe("request id in logs", () => {
  it("adds the request id of the current context to every line", () => {
    const out = capture();
    const logger = createLogger("info", out.stream);
    requestContext.run({ requestId: "req-abc-12345" }, () => {
      logger.info("inside");
      new PinoLoggerService(logger).log("from nest", "SomeContext");
    });
    logger.info("outside");
    const [inside, nest, outside] = out.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(inside).toMatchObject({ requestId: "req-abc-12345", msg: "inside" });
    expect(nest).toMatchObject({ requestId: "req-abc-12345", context: "SomeContext", msg: "from nest" });
    expect(outside).not.toHaveProperty("requestId");
  });
});
