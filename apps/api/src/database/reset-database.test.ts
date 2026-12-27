import { describe, expect, it, vi } from "vitest";
import { resetDatabase, type TestDatabase } from "./test-database.js";

describe("resetDatabase with a role that may not set session_replication_role", () => {
  it("fails with the database error and gives the connection back, destroyed, so the pool can close", async () => {
    const denied = Object.assign(new Error('permission denied to set parameter "session_replication_role"'), { code: "42501" });
    const client = { query: vi.fn().mockRejectedValue(denied), release: vi.fn() };
    const db = { pool: { connect: vi.fn().mockResolvedValue(client) } } as unknown as TestDatabase;

    await expect(resetDatabase(db)).rejects.toMatchObject({ code: "42501" });
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith(expect.anything());
  });
});
