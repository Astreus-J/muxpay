import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Logger } from "pino";
import type { AppConfig } from "../common/config.js";
import { APP_CONFIG, LOGGER } from "../common/tokens.js";
import { IndexerStatusReader } from "./indexer-status.reader.js";
import { renderMetrics } from "./prometheus.js";

export type MetricsServerConfig = Pick<AppConfig, "METRICS_PORT" | "METRICS_HOST">;

export const METRICS_PATH = "/internal/metrics";
const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/**
 * `GET /internal/metrics` on its own listener (I-08). It is a second server, not a route of the public one, so the public
 * port can never serve it, whatever a proxy in front is configured to forward. Off unless `METRICS_PORT` is set.
 */
@Injectable()
export class MetricsServer implements OnApplicationBootstrap, OnApplicationShutdown {
  private server: Server | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: MetricsServerConfig,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly reader: IndexerStatusReader,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.config.METRICS_PORT === undefined) return;
    await this.listen(this.config.METRICS_PORT, this.config.METRICS_HOST);
  }

  /** Starts the listener. Port 0 picks a free one; the bound port is returned. */
  async listen(port: number, host: string): Promise<number> {
    const server = createServer((req, res) => void this.handle(req.method, req.url, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    const bound = (server.address() as AddressInfo).port;
    this.logger.info({ port: bound, host, entry: "metrics" }, "listening");
    return bound;
  }

  async onApplicationShutdown(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async handle(method: string | undefined, url: string | undefined, res: ServerResponse): Promise<void> {
    const path = (url ?? "").split("?")[0];
    if (path !== METRICS_PATH) return end(res, 404, "not found\n");
    if (method !== "GET") {
      res.setHeader("Allow", "GET");
      return end(res, 405, "method not allowed\n");
    }
    try {
      end(res, 200, renderMetrics(await this.reader.read()));
    } catch (err) {
      // Not the error text: it can carry connection details.
      this.logger.warn({ err }, "metrics could not be read");
      end(res, 503, "metrics unavailable\n");
    }
  }
}

function end(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "Content-Type": CONTENT_TYPE, "Cache-Control": "no-store" });
  res.end(body);
}
