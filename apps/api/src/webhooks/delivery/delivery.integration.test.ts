import { randomBytes } from "node:crypto";
import { signWebhook, verifyWebhookSignature, WEBHOOK_SIGNATURE_HEADER } from "@muxpay/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SecretBox } from "../../common/secret-box.js";
import { createTestDatabase, failure, resetDatabase, shouldRunDatabaseTests, type TestDatabase } from "../../database/test-database.js";
import { webhookSecretContext } from "../webhook-endpoints.service.js";
import { DEFAULT_LEASE_MS, WebhookDeliveryService, type AttemptReport } from "./delivery.service.js";
import { RETRY_DELAYS_MS } from "./retry-schedule.js";
import { DELIVERY_TIMEOUT_MS, type WebhookHttp, type WebhookRequest, type WebhookResponse } from "./safe-http.js";

/**
 * One attempt at a time against a real Postgres (W-05): the claim, what is sent and signed, what is recorded, the
 * whole retry schedule on a fake clock, and the rules the tables enforce on the attempt log.
 */

let db: TestDatabase;
const box = new SecretBox([randomBytes(32).toString("base64")]);
const SECRET = `whsec_${randomBytes(12).toString("hex")}`;
const T0 = new Date("2026-12-19T12:00:00.000Z");

/** A clock that only moves when a test says so. */
class Clock {
  constructor(public now = new Date(T0)) {}
  read = (): Date => new Date(this.now);
  set(ms: number): void {
    this.now = new Date(ms);
  }
  advance(ms: number): void {
    this.now = new Date(this.now.getTime() + ms);
  }
}

/** The network, replaced: records what it was asked to send and answers from a script. */
class FakeHttp implements WebhookHttp {
  readonly requests: WebhookRequest[] = [];
  answer: (request: WebhookRequest) => Promise<WebhookResponse> | WebhookResponse = () => reply(200);
  post(request: WebhookRequest): Promise<WebhookResponse> {
    this.requests.push(request);
    return Promise.resolve(this.answer(request));
  }
}
const reply = (status: number): WebhookResponse => ({ kind: "response", status, durationMs: 12 });
const noAnswer = (message = "no answer within 10 s"): WebhookResponse => ({ kind: "failure", reason: "timeout", message, durationMs: 10_000 });

const logs: { level: string; fields: Record<string, unknown>; message: string }[] = [];
const logger = {
  info: (fields: Record<string, unknown>, message: string) => void logs.push({ level: "info", fields, message }),
  warn: (fields: Record<string, unknown>, message: string) => void logs.push({ level: "warn", fields, message }),
  error: (fields: Record<string, unknown>, message: string) => void logs.push({ level: "error", fields, message }),
};

interface Fixture {
  tenantId: string;
  endpointId: string;
  eventId: string;
  deliveryId: string;
  envelope: Record<string, unknown>;
}

let counter = 0;
async function tenant(): Promise<string> {
  return (await db.prisma.tenant.create({ data: { name: `w05-${++counter}` } })).id;
}
async function endpointFor(
  tenantId: string,
  patch: {
    status?: "active" | "disabled";
    secret?: string;
    sealedWith?: SecretBox;
    previousSecret?: string;
    previousSecretSealedWith?: SecretBox;
    previousSecretExpiresAt?: Date;
  } = {},
): Promise<string> {
  const context = webhookSecretContext(tenantId);
  const sealed = (patch.sealedWith ?? box).seal(patch.secret ?? SECRET, context);
  const previous = patch.previousSecret === undefined ? null : (patch.previousSecretSealedWith ?? box).seal(patch.previousSecret, context);
  const disabled = patch.status === "disabled";
  return (
    await db.prisma.webhookEndpoint.create({
      data: {
        tenantId,
        url: `https://hooks.example.test/${++counter}`,
        events: ["reconciliation.mismatch"],
        status: patch.status ?? "active",
        disabledAt: disabled ? new Date(T0) : null,
        createdAt: new Date(T0.getTime() - 86_400_000),
        secretCiphertext: new Uint8Array(sealed.ciphertext),
        secretKeyId: sealed.keyId,
        ...(previous === null
          ? {}
          : {
              previousSecretCiphertext: new Uint8Array(previous.ciphertext),
              previousSecretKeyId: previous.keyId,
              previousSecretExpiresAt: patch.previousSecretExpiresAt ?? new Date(T0.getTime() + 3_600_000),
            }),
      },
    })
  ).id;
}
async function deliveryFor(tenantId: string, endpointId: string, patch: { nextAttemptAt?: Date; attemptCount?: number } = {}): Promise<Fixture> {
  const eventId = `evt_${randomBytes(16).toString("hex")}`;
  const envelope = {
    id: eventId,
    type: "reconciliation.mismatch",
    api_version: "2026-12-01",
    created_at: T0.toISOString(),
    data: { amount: "10000000", note: "é ✓" },
  };
  await db.prisma.webhookEvent.create({ data: { id: eventId, tenantId, type: "reconciliation.mismatch", dedupeKey: `k:${eventId}`, payload: envelope } });
  const delivery = await db.prisma.webhookDelivery.create({
    data: { tenantId, eventId, endpointId, nextAttemptAt: patch.nextAttemptAt ?? T0, attemptCount: patch.attemptCount ?? 0 },
  });
  return { tenantId, endpointId, eventId, deliveryId: delivery.id, envelope };
}
async function fixture(patch: Parameters<typeof endpointFor>[1] = {}): Promise<Fixture> {
  const tenantId = await tenant();
  return deliveryFor(tenantId, await endpointFor(tenantId, patch));
}

function setup(clock = new Clock(), options: { random?: () => number; leaseMs?: number } = {}) {
  const http = new FakeHttp();
  const service = new WebhookDeliveryService({
    prisma: db.prisma,
    secrets: box,
    http,
    logger,
    clock: clock.read,
    random: options.random ?? (() => 0.5),
    ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
  });
  return { clock, http, service };
}
const deliveryRow = (id: string) => db.prisma.webhookDelivery.findUniqueOrThrow({ where: { id } });
const attemptsOf = (deliveryId: string) => db.prisma.webhookAttempt.findMany({ where: { deliveryId }, orderBy: { attemptNumber: "asc" } });

describe.skipIf(!shouldRunDatabaseTests)("delivering one outbox row", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterAll(async () => {
    if (db) await db.drop();
  });

  describe("what is sent", () => {
    it("posts the stored envelope, signed with the endpoint's secret at the time of the attempt, with the delivery headers", async () => {
      const f = await fixture();
      const { service, http, clock } = setup();

      const report = await service.attempt(f.deliveryId);

      expect(report).toEqual({ status: "delivered", attemptNumber: 1 });
      expect(http.requests).toHaveLength(1);
      const sent = http.requests[0] as WebhookRequest;
      const endpoint = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: f.endpointId } });
      expect(sent.url).toBe(endpoint.url);
      expect(JSON.parse(sent.body)).toEqual(f.envelope);
      // Compact, as JSON.stringify writes it: the receiver signs and checks the bytes, not our formatting.
      expect(sent.body).toBe(JSON.stringify(JSON.parse(sent.body)));
      expect(sent.headers).toMatchObject({
        "Content-Type": "application/json",
        "User-Agent": "MuxPay-Webhooks/1",
        "MuxPay-Event-Id": f.eventId,
        "MuxPay-Delivery-Attempt": "1",
      });
      const header = sent.headers[WEBHOOK_SIGNATURE_HEADER] as string;
      expect(header).toMatch(new RegExp(`^t=${clock.now.getTime() / 1000},v1=[0-9a-f]{64}$`));
      // The receiver's own check, with the receiver's own clock.
      expect(() => verifyWebhookSignature(sent.body, header, SECRET, { now: clock.now })).not.toThrow();
      expect(() => verifyWebhookSignature(sent.body, header, `${SECRET}x`, { now: clock.now })).toThrow();
    });

    it("sends the same bytes and the same event id on every attempt, with the attempt number and a fresh signature", async () => {
      const f = await fixture();
      const { service, http, clock } = setup();
      http.answer = () => reply(500);

      await service.attempt(f.deliveryId);
      clock.advance(10_000);
      await service.attempt(f.deliveryId);

      const [first, second] = http.requests as [WebhookRequest, WebhookRequest];
      expect(second.body).toBe(first.body);
      expect(second.headers["MuxPay-Event-Id"]).toBe(first.headers["MuxPay-Event-Id"]);
      expect([first.headers["MuxPay-Delivery-Attempt"], second.headers["MuxPay-Delivery-Attempt"]]).toEqual(["1", "2"]);
      expect(second.headers[WEBHOOK_SIGNATURE_HEADER]).not.toBe(first.headers[WEBHOOK_SIGNATURE_HEADER]);
      expect(second.headers[WEBHOOK_SIGNATURE_HEADER]).toMatch(new RegExp(`^t=${clock.now.getTime() / 1000},`));
    });

    it("does not write the secret, the body or the signature to the log", async () => {
      logs.length = 0;
      const f = await fixture();
      const { service, http } = setup();
      http.answer = () => reply(500);
      await service.attempt(f.deliveryId);
      const text = JSON.stringify(logs);
      expect(logs.length).toBeGreaterThan(0);
      for (const secret of [SECRET, "v1=", "10000000", "hooks.example.test/"]) expect(text).not.toContain(secret);
      expect(text).toContain("hooks.example.test");
    });
  });

  describe("secret rotation (W-08)", () => {
    const PREVIOUS = `whsec_${randomBytes(12).toString("hex")}`;
    const EXPIRES = new Date(T0.getTime() + 3_600_000);

    it("signs with the current and previous secrets during the overlap, in that order", async () => {
      const f = await fixture({ secret: SECRET, previousSecret: PREVIOUS, previousSecretExpiresAt: EXPIRES });
      const { service, http, clock } = setup();

      const report = await service.attempt(f.deliveryId);

      expect(report).toEqual({ status: "delivered", attemptNumber: 1 });
      const sent = http.requests[0] as WebhookRequest;
      const header = sent.headers[WEBHOOK_SIGNATURE_HEADER] as string;
      expect(header).toBe(signWebhook(sent.body, [SECRET, PREVIOUS], Math.floor(clock.now.getTime() / 1000)));
      expect(header.match(/v1=/g)).toHaveLength(2);
      // Either secret verifies, so receivers that still hold the old one keep working.
      expect(() => verifyWebhookSignature(sent.body, header, SECRET, { now: clock.now })).not.toThrow();
      expect(() => verifyWebhookSignature(sent.body, header, PREVIOUS, { now: clock.now })).not.toThrow();
      expect(() => verifyWebhookSignature(sent.body, header, `${PREVIOUS}x`, { now: clock.now })).toThrow();
    });

    it("stops signing with the previous secret when the overlap ends", async () => {
      const f = await fixture({ previousSecret: PREVIOUS, previousSecretExpiresAt: EXPIRES });
      const earlier = await deliveryFor(f.tenantId, f.endpointId);
      const { service, http, clock } = setup();

      // One millisecond before the window closes: both signatures are sent.
      clock.set(EXPIRES.getTime() - 1);
      await service.attempt(earlier.deliveryId);
      const during = http.requests[0] as WebhookRequest;
      const duringHeader = during.headers[WEBHOOK_SIGNATURE_HEADER] as string;
      expect(duringHeader.match(/v1=/g)).toHaveLength(2);
      expect(() => verifyWebhookSignature(during.body, duringHeader, PREVIOUS, { now: clock.now })).not.toThrow();

      // At the expiry instant the old secret is no longer included.
      clock.set(EXPIRES.getTime());
      await service.attempt(f.deliveryId);
      const after = http.requests[1] as WebhookRequest;
      const afterHeader = after.headers[WEBHOOK_SIGNATURE_HEADER] as string;
      expect(afterHeader.match(/v1=/g)).toHaveLength(1);
      expect(afterHeader).toBe(signWebhook(after.body, SECRET, Math.floor(clock.now.getTime() / 1000)));
      expect(() => verifyWebhookSignature(after.body, afterHeader, SECRET, { now: clock.now })).not.toThrow();
      expect(() => verifyWebhookSignature(after.body, afterHeader, PREVIOUS, { now: clock.now })).toThrow(/No v1 signature matches/);
    });

    it("sends nothing while an unexpired previous secret cannot be opened", async () => {
      const other = new SecretBox([randomBytes(32).toString("base64")]);
      const f = await fixture({ previousSecret: PREVIOUS, previousSecretSealedWith: other, previousSecretExpiresAt: EXPIRES });
      const { service, http } = setup();

      const report = await service.attempt(f.deliveryId);

      expect(report).toMatchObject({ status: "retry", attemptNumber: 1 });
      expect(http.requests).toHaveLength(0);
      expect(await deliveryRow(f.deliveryId)).toMatchObject({
        status: "pending",
        lastStatusCode: null,
        lastError: "the endpoint's signing secret could not be opened",
      });
    });

    it("ignores an expired previous secret even when it cannot be opened", async () => {
      const other = new SecretBox([randomBytes(32).toString("base64")]);
      const f = await fixture({
        previousSecret: PREVIOUS,
        previousSecretSealedWith: other,
        previousSecretExpiresAt: new Date(T0.getTime() - 1),
      });
      const { service, http } = setup();

      expect(await service.attempt(f.deliveryId)).toEqual({ status: "delivered", attemptNumber: 1 });
      expect(http.requests).toHaveLength(1);
      const sent = http.requests[0] as WebhookRequest;
      expect((sent.headers[WEBHOOK_SIGNATURE_HEADER] as string).match(/v1=/g)).toHaveLength(1);
    });
  });

  describe("what is recorded", () => {
    it("marks a 2xx as delivered and logs the attempt", async () => {
      const f = await fixture();
      const { service, clock } = setup();
      clock.advance(1500);
      await service.attempt(f.deliveryId);

      expect(await deliveryRow(f.deliveryId)).toMatchObject({
        status: "delivered",
        attemptCount: 1,
        nextAttemptAt: null,
        lastStatusCode: 200,
        lastError: null,
        deliveredAt: clock.now,
      });
      expect(await attemptsOf(f.deliveryId)).toEqual([
        expect.objectContaining({ tenantId: f.tenantId, attemptNumber: 1, statusCode: 200, durationMs: 12, error: null, attemptedAt: clock.now }),
      ]);
    });

    it("keeps a failed attempt pending, with the next time, the status and why", async () => {
      const f = await fixture();
      const { service, clock } = setup();
      const http = new FakeHttp();
      http.answer = () => reply(503);
      const failing = new WebhookDeliveryService({ prisma: db.prisma, secrets: box, http, logger, clock: clock.read, random: () => 0.5 });

      const report = await failing.attempt(f.deliveryId);

      expect(report).toEqual({ status: "retry", attemptNumber: 1, nextAttemptAt: new Date(T0.getTime() + 10_000) });
      expect(await deliveryRow(f.deliveryId)).toMatchObject({
        status: "pending",
        attemptCount: 1,
        nextAttemptAt: new Date(T0.getTime() + 10_000),
        lastStatusCode: 503,
        lastError: "HTTP 503",
        deliveredAt: null,
      });
      expect(await attemptsOf(f.deliveryId)).toEqual([expect.objectContaining({ attemptNumber: 1, statusCode: 503, error: "HTTP 503" })]);
      void service;
    });

    it("records an attempt that got no answer with no status and the reason", async () => {
      const f = await fixture();
      const { service, http } = setup();
      http.answer = () => noAnswer();
      await service.attempt(f.deliveryId);

      expect(await deliveryRow(f.deliveryId)).toMatchObject({ status: "pending", lastStatusCode: null, lastError: "no answer within 10 s" });
      expect(await attemptsOf(f.deliveryId)).toEqual([expect.objectContaining({ statusCode: null, durationMs: 10_000, error: "no answer within 10 s" })]);
    });

    it("clears the last error and status of an earlier failure once it is delivered", async () => {
      const f = await fixture();
      const { service, http, clock } = setup();
      http.answer = () => reply(500);
      await service.attempt(f.deliveryId);
      http.answer = () => reply(201);
      clock.advance(10_000);
      await service.attempt(f.deliveryId);

      expect(await deliveryRow(f.deliveryId)).toMatchObject({ status: "delivered", attemptCount: 2, lastStatusCode: 201, lastError: null });
      expect((await attemptsOf(f.deliveryId)).map((a) => a.statusCode)).toEqual([500, 201]);
    });

    it("does not overwrite a delivery that changed while the request was in flight, but still logs the attempt", async () => {
      const f = await fixture();
      const { service, http } = setup();
      http.answer = async () => {
        await db.prisma.webhookDelivery.update({ where: { id: f.deliveryId }, data: { status: "failed", nextAttemptAt: null } });
        return reply(200);
      };
      await service.attempt(f.deliveryId);

      expect(await deliveryRow(f.deliveryId)).toMatchObject({ status: "failed", nextAttemptAt: null, deliveredAt: null });
      expect(await attemptsOf(f.deliveryId)).toHaveLength(1);
    });
  });

  describe("the schedule on a fake clock (ADR-0012)", () => {
    it.each([
      ["at the shortest of the jitter band", 0],
      ["in the middle", 0.5],
      ["at the longest", 0.999_999],
    ])("makes nine attempts and then fails, %s", async (_name, draw) => {
      const f = await fixture();
      const { service, http, clock } = setup(new Clock(), { random: () => draw });
      http.answer = () => reply(500);

      const reports: AttemptReport[] = [];
      for (let attempt = 1; attempt <= 9; attempt++) {
        const report = await service.attempt(f.deliveryId);
        reports.push(report);
        if (report.status !== "retry") break;
        const row = await deliveryRow(f.deliveryId);
        const wait = (row.nextAttemptAt as Date).getTime() - clock.now.getTime();
        const base = RETRY_DELAYS_MS[attempt - 1] as number;
        // The band is 80% to 120% of the base, and the draw picks the point in it.
        const expected = base * 0.8 + base * 0.4 * draw;
        expect(wait, `wait after attempt ${attempt}`).toBeGreaterThanOrEqual(Math.floor(expected));
        expect(wait, `wait after attempt ${attempt}`).toBeLessThanOrEqual(Math.ceil(expected));
        expect(report).toMatchObject({ nextAttemptAt: row.nextAttemptAt });

        // One millisecond early: not due, nothing is sent.
        clock.set((row.nextAttemptAt as Date).getTime() - 1);
        const before = http.requests.length;
        expect(await service.attempt(f.deliveryId)).toEqual({ status: "skipped" });
        expect(http.requests).toHaveLength(before);
        clock.set((row.nextAttemptAt as Date).getTime());
      }

      expect(reports.map((r) => r.status)).toEqual(["retry", "retry", "retry", "retry", "retry", "retry", "retry", "retry", "failed"]);
      expect(reports.at(-1)).toEqual({ status: "failed", attemptNumber: 9, reason: "exhausted" });
      expect(http.requests).toHaveLength(9);
      expect(http.requests.map((r) => r.headers["MuxPay-Delivery-Attempt"])).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
      expect(await deliveryRow(f.deliveryId)).toMatchObject({
        status: "failed",
        attemptCount: 9,
        nextAttemptAt: null,
        lastStatusCode: 500,
        lastError: "HTTP 500",
        deliveredAt: null,
      });
      expect((await attemptsOf(f.deliveryId)).map((a) => a.attemptNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      // About two days in all (sum of the waits), at the middle of the band.
      if (draw === 0.5) expect(clock.now.getTime() - T0.getTime()).toBe(RETRY_DELAYS_MS.reduce((a, b) => a + b, 0));
    });

    it("sends nothing more once it has failed", async () => {
      const f = await fixture();
      const { service, http, clock } = setup();
      await db.prisma.webhookDelivery.update({ where: { id: f.deliveryId }, data: { status: "failed", nextAttemptAt: null, attemptCount: 9 } });
      clock.advance(10 * 24 * 3_600_000);
      expect(await service.attempt(f.deliveryId)).toEqual({ status: "skipped" });
      expect(http.requests).toHaveLength(0);
    });

    it("can still deliver on the ninth attempt", async () => {
      const f = await fixture();
      const { service, http, clock } = setup();
      await db.prisma.webhookDelivery.update({ where: { id: f.deliveryId }, data: { attemptCount: 8 } });
      clock.advance(1000);
      http.answer = () => reply(200);
      expect(await service.attempt(f.deliveryId)).toEqual({ status: "delivered", attemptNumber: 9 });
    });
  });

  describe("410 Gone", () => {
    it("disables the endpoint, ends the delivery without retrying, and says why", async () => {
      const f = await fixture();
      const { service, http, clock } = setup();
      http.answer = () => reply(410);
      clock.advance(5000);

      const report = await service.attempt(f.deliveryId);

      expect(report).toEqual({ status: "failed", attemptNumber: 1, reason: "gone" });
      expect(await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: f.endpointId } })).toMatchObject({ status: "disabled", disabledAt: clock.now });
      expect(await deliveryRow(f.deliveryId)).toMatchObject({ status: "failed", nextAttemptAt: null, lastStatusCode: 410, deliveredAt: null });
      expect((await deliveryRow(f.deliveryId)).lastError).toContain("410");
      expect(await attemptsOf(f.deliveryId)).toEqual([expect.objectContaining({ statusCode: 410 })]);
      expect(logs.some((l) => l.level === "warn" && l.message.includes("410"))).toBe(true);
    });

    it("sends nothing more to that endpoint: its other deliveries end without a request", async () => {
      const f = await fixture();
      const other = await deliveryFor(f.tenantId, f.endpointId);
      const { service, http } = setup();
      http.answer = () => reply(410);
      await service.attempt(f.deliveryId);
      expect(http.requests).toHaveLength(1);

      const report = await service.attempt(other.deliveryId);

      expect(report).toEqual({ status: "failed", attemptNumber: 1, reason: "endpoint_disabled" });
      expect(http.requests).toHaveLength(1);
      expect(await deliveryRow(other.deliveryId)).toMatchObject({
        status: "failed",
        nextAttemptAt: null,
        lastStatusCode: null,
        lastError: "the endpoint is disabled, so nothing was sent",
      });
      expect(await attemptsOf(other.deliveryId)).toEqual([
        expect.objectContaining({ statusCode: null, error: "the endpoint is disabled, so nothing was sent" }),
      ]);
    });

    it("keeps the disable time of an endpoint that was already disabled", async () => {
      const f = await fixture();
      const { service, http } = setup();
      http.answer = async () => {
        await db.prisma.webhookEndpoint.update({ where: { id: f.endpointId }, data: { status: "disabled", disabledAt: new Date("2026-12-19T11:00:00.000Z") } });
        return reply(410);
      };
      await service.attempt(f.deliveryId);
      expect((await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: f.endpointId } })).disabledAt).toEqual(new Date("2026-12-19T11:00:00.000Z"));
    });
  });

  describe("an endpoint switched off before its delivery", () => {
    it("is not sent to", async () => {
      const f = await fixture({ status: "disabled" });
      const { service, http } = setup();
      expect(await service.attempt(f.deliveryId)).toEqual({ status: "failed", attemptNumber: 1, reason: "endpoint_disabled" });
      expect(http.requests).toHaveLength(0);
    });
  });

  describe("claiming", () => {
    it("lets only one of many simultaneous attempts send", async () => {
      const f = await fixture();
      const { service, http } = setup();
      http.answer = async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return reply(200);
      };

      const reports = await Promise.all(Array.from({ length: 8 }, () => service.attempt(f.deliveryId)));

      expect(reports.filter((r) => r.status === "delivered")).toHaveLength(1);
      expect(reports.filter((r) => r.status === "skipped")).toHaveLength(7);
      expect(http.requests).toHaveLength(1);
      expect(await attemptsOf(f.deliveryId)).toHaveLength(1);
      expect((await deliveryRow(f.deliveryId)).attemptCount).toBe(1);
    });

    it("holds the delivery for the lease while it is sent, then makes it due again if the worker never answers", async () => {
      const f = await fixture();
      const { service, http, clock } = setup(new Clock(), { leaseMs: 60_000 });
      // A worker that claims and dies: the claim without the rest.
      await db.prisma
        .$executeRaw`UPDATE webhook_deliveries SET attempt_count = 1, next_attempt_at = ${new Date(T0.getTime() + 60_000)} WHERE id = ${f.deliveryId}::uuid`;

      clock.advance(59_999);
      expect(await service.attempt(f.deliveryId)).toEqual({ status: "skipped" });
      clock.advance(1);
      expect(await service.attempt(f.deliveryId)).toEqual({ status: "delivered", attemptNumber: 2 });
      expect(http.requests).toHaveLength(1);
      expect(await attemptsOf(f.deliveryId)).toEqual([expect.objectContaining({ attemptNumber: 2 })]);
    });

    it("pushes next_attempt_at out by the lease while the request is in flight", async () => {
      const f = await fixture();
      const { service, http, clock } = setup(new Clock(), { leaseMs: 90_000 });
      let during: Date | null | undefined;
      http.answer = async () => {
        during = (await deliveryRow(f.deliveryId)).nextAttemptAt;
        return reply(200);
      };
      await service.attempt(f.deliveryId);
      expect(during).toEqual(new Date(clock.now.getTime() + 90_000));
    });

    it("keeps the lease longer than an attempt can last", () => {
      expect(DEFAULT_LEASE_MS).toBeGreaterThan(DELIVERY_TIMEOUT_MS * 3);
    });

    it("does not let a slow attempt overwrite the result of the one that took over after its lease ran out", async () => {
      const f = await fixture();
      const { service, http, clock } = setup(new Clock(), { leaseMs: 1000 });
      let calls = 0;
      http.answer = async () => {
        calls++;
        if (calls > 1) return reply(502);
        // The first attempt hangs; its lease runs out and another worker takes the delivery over.
        clock.advance(1001);
        expect(await service.attempt(f.deliveryId)).toMatchObject({ status: "retry", attemptNumber: 2 });
        return reply(503);
      };

      expect(await service.attempt(f.deliveryId)).toMatchObject({ status: "retry", attemptNumber: 1 });

      // The row keeps what attempt 2 decided; attempt 1 is in the log but did not rewrite the delivery.
      expect(await deliveryRow(f.deliveryId)).toMatchObject({ attemptCount: 2, lastStatusCode: 502 });
      expect((await attemptsOf(f.deliveryId)).map((a) => [a.attemptNumber, a.statusCode])).toEqual([
        [1, 503],
        [2, 502],
      ]);
    });

    it.each(["delivered", "failed"] as const)("does not touch a %s delivery", async (status) => {
      const f = await fixture();
      const { service, http } = setup();
      await db.prisma.webhookDelivery.update({
        where: { id: f.deliveryId },
        data: status === "delivered" ? { status, nextAttemptAt: null, deliveredAt: T0, attemptCount: 1 } : { status, nextAttemptAt: null },
      });
      expect(await service.attempt(f.deliveryId)).toEqual({ status: "skipped" });
      expect(http.requests).toHaveLength(0);
    });

    it("skips a delivery that is not there", async () => {
      const { service } = setup();
      expect(await service.attempt("0194b0e0-0000-7000-8000-000000000000")).toEqual({ status: "skipped" });
    });
  });

  describe("a secret that cannot be opened", () => {
    it("sends nothing, keeps the delivery pending and says so without naming the secret", async () => {
      const other = new SecretBox([randomBytes(32).toString("base64")]);
      const f = await fixture({ sealedWith: other });
      const { service, http } = setup();

      const report = await service.attempt(f.deliveryId);

      expect(report).toMatchObject({ status: "retry", attemptNumber: 1 });
      expect(http.requests).toHaveLength(0);
      // Not the receiver's fault: the operator is told, without the secret or the endpoint.
      const error = logs.filter((l) => l.level === "error" && l.message === "webhook endpoint secret could not be opened").at(-1);
      expect(error?.fields).toEqual({ eventId: f.eventId, attempt: 1 });
      expect(await deliveryRow(f.deliveryId)).toMatchObject({
        status: "pending",
        lastStatusCode: null,
        lastError: "the endpoint's signing secret could not be opened",
      });
    });

    it("does not open a secret sealed for another tenant", async () => {
      const tenantA = await tenant();
      const tenantB = await tenant();
      const sealed = box.seal(SECRET, webhookSecretContext(tenantA));
      const endpointId = (
        await db.prisma.webhookEndpoint.create({
          data: {
            tenantId: tenantB,
            url: "https://hooks.example.test/x",
            events: ["reconciliation.mismatch"],
            secretCiphertext: new Uint8Array(sealed.ciphertext),
            secretKeyId: sealed.keyId,
          },
        })
      ).id;
      const f = await deliveryFor(tenantB, endpointId);
      const { service, http } = setup();
      expect(await service.attempt(f.deliveryId)).toMatchObject({ status: "retry" });
      expect(http.requests).toHaveLength(0);
    });
  });

  describe("listing what is due", () => {
    // These count rows across the whole table, so they start from an empty one.
    beforeEach(async () => {
      await resetDatabase(db);
    });

    it("lists pending deliveries that are due, oldest first, and nothing else", async () => {
      const tenantId = await tenant();
      const endpointId = await endpointFor(tenantId);
      const clock = new Clock(new Date("2027-03-01T00:00:00.000Z"));
      const at = (s: number): Date => new Date(clock.now.getTime() + s * 1000);
      const late = await deliveryFor(tenantId, endpointId, { nextAttemptAt: at(-1) });
      const early = await deliveryFor(tenantId, endpointId, { nextAttemptAt: at(-100), attemptCount: 3 });
      const now = await deliveryFor(tenantId, endpointId, { nextAttemptAt: at(0) });
      await deliveryFor(tenantId, endpointId, { nextAttemptAt: at(1) });
      const done = await deliveryFor(tenantId, endpointId, { nextAttemptAt: at(-50) });
      await db.prisma.webhookDelivery.update({
        where: { id: done.deliveryId },
        data: { status: "delivered", nextAttemptAt: null, deliveredAt: T0, attemptCount: 1 },
      });
      const { service } = setup(clock);

      const due = await service.listDue(100);

      expect(due.map((d) => d.id)).toEqual([early.deliveryId, late.deliveryId, now.deliveryId]);
      expect(due[0]).toEqual({ id: early.deliveryId, attemptCount: 3, nextAttemptAt: at(-100) });
    });

    it("pages with a keyset, without repeating or skipping, even when many share a time", async () => {
      const tenantId = await tenant();
      const endpointId = await endpointFor(tenantId);
      const clock = new Clock(new Date("2027-06-01T00:00:00.000Z"));
      const same = new Date(clock.now.getTime() - 5000);
      const ids: string[] = [];
      for (let n = 0; n < 7; n++)
        ids.push((await deliveryFor(tenantId, endpointId, { nextAttemptAt: n < 4 ? same : new Date(same.getTime() + n) })).deliveryId);
      const { service } = setup(clock);

      const seen: string[] = [];
      let after: { nextAttemptAt: Date; id: string } | undefined;
      for (;;) {
        const page = await service.listDue(3, after);
        seen.push(...page.map((d) => d.id));
        const last = page.at(-1);
        if (last === undefined || page.length < 3) break;
        after = { nextAttemptAt: last.nextAttemptAt, id: last.id };
      }

      expect(seen).toHaveLength(7);
      expect(new Set(seen)).toEqual(new Set(ids));
    });
  });

  describe("the attempt log (webhook_attempts)", () => {
    async function logged(): Promise<{ f: Fixture; attemptId: string }> {
      const f = await fixture();
      const { service, http } = setup();
      http.answer = () => reply(500);
      await service.attempt(f.deliveryId);
      return { f, attemptId: ((await attemptsOf(f.deliveryId))[0] as { id: string }).id };
    }
    /** Straight SQL, so that what answers is the table and not the client in front of it. */
    const insert = (
      f: Fixture,
      patch: { tenantId?: string; attemptNumber?: number; statusCode?: number | null; durationMs?: number; error?: string | null },
    ) => {
      const row = { tenantId: f.tenantId, attemptNumber: 5, statusCode: 200, durationMs: 1, error: null, ...patch };
      return db.pool.query(
        `INSERT INTO webhook_attempts (id, tenant_id, delivery_id, attempt_number, attempted_at, status_code, duration_ms, error)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7)`,
        [row.tenantId, f.deliveryId, row.attemptNumber, T0, row.statusCode, row.durationMs, row.error],
      );
    };

    it("refuses to be edited", async () => {
      const { attemptId } = await logged();
      const error = await failure(db.pool.query("UPDATE webhook_attempts SET status_code = 200 WHERE id = $1", [attemptId]));
      expect(error).toMatchObject({ code: "23000" });
      expect(error?.message).toContain("never updated");
    });

    it("refuses a second row for the same attempt of a delivery", async () => {
      const { f } = await logged();
      expect(await failure(insert(f, { attemptNumber: 1 }))).toMatchObject({ code: "23505" });
    });

    it("refuses an attempt number below 1, a status outside 100-599 and a negative duration", async () => {
      const f = await fixture();
      expect((await failure(insert(f, { attemptNumber: 0 })))?.message).toContain("webhook_attempts_number_check");
      expect((await failure(insert(f, { statusCode: 99 })))?.message).toContain("webhook_attempts_status_code_check");
      expect((await failure(insert(f, { statusCode: 600 })))?.message).toContain("webhook_attempts_status_code_check");
      expect((await failure(insert(f, { durationMs: -1 })))?.message).toContain("webhook_attempts_duration_check");
    });

    it("refuses an attempt that says neither what answered nor what went wrong", async () => {
      const f = await fixture();
      expect((await failure(insert(f, { statusCode: null, error: null })))?.message).toContain("webhook_attempts_outcome_check");
      expect(await failure(insert(f, { statusCode: null, error: "no answer" }))).toBeUndefined();
    });

    it("refuses an error longer than 2000 characters", async () => {
      const f = await fixture();
      expect((await failure(insert(f, { statusCode: null, error: "x".repeat(2001) })))?.message).toContain("webhook_attempts_error_length_check");
    });

    it("refuses a delivery of another tenant", async () => {
      const f = await fixture();
      const otherTenant = await tenant();
      expect(await failure(insert(f, { tenantId: otherTenant }))).toMatchObject({ code: "23503" });
    });

    it("keeps its delivery from being deleted while it has attempts", async () => {
      const { f } = await logged();
      expect(await failure(db.pool.query("DELETE FROM webhook_deliveries WHERE id = $1", [f.deliveryId]))).toMatchObject({ code: "23503" });
    });
  });
});
