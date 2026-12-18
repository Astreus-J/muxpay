import { describe, expect, it } from "vitest";
import { ShutdownController } from "./shutdown.js";

describe("ShutdownController", () => {
  it("resolves with the reason and an exit code of zero by default", async () => {
    const controller = new ShutdownController();
    controller.request("done");
    await expect(controller.requested).resolves.toEqual({ reason: "done", exitCode: 0 });
  });

  it("carries the exit code it was given", async () => {
    const controller = new ShutdownController();
    controller.request("indexer failed", 1);
    await expect(controller.requested).resolves.toEqual({ reason: "indexer failed", exitCode: 1 });
  });

  it("keeps the first request", async () => {
    const controller = new ShutdownController();
    controller.request("first", 1);
    controller.request("second", 0);
    await expect(controller.requested).resolves.toEqual({ reason: "first", exitCode: 1 });
  });

  it("stays pending until someone asks", async () => {
    const controller = new ShutdownController();
    const outcome = await Promise.race([controller.requested.then(() => "requested"), new Promise((resolve) => setTimeout(() => resolve("pending"), 20))]);
    expect(outcome).toBe("pending");
  });
});
