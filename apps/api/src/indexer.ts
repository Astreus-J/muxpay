import { IndexerAppModule } from "./app.module.js";
import { startContext } from "./bootstrap.js";

await startContext("indexer", IndexerAppModule);
