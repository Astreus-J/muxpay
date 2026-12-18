import { WorkerAppModule } from "./app.module.js";
import { startContext } from "./bootstrap.js";

await startContext("worker", WorkerAppModule);
