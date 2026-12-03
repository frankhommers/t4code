import * as Layer from "effect/Layer";

import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as ActiveWaitBus from "./activeWaits/ActiveWaitBus.ts";
import * as ActiveWaitService from "./activeWaits/ActiveWaitService.ts";
import * as SyncedDraftService from "./drafts/SyncedDraftService.ts";
import * as ExternalWatchReactor from "./externalWatches/ExternalWatchReactor.ts";
import * as ExternalWatchService from "./externalWatches/ExternalWatchService.ts";
import type * as T4Sqlite from "./persistence/T4Sqlite.ts";
import * as ThreadTaskReactor from "./threadTasks/ThreadTaskReactor.ts";
import * as ThreadTaskService from "./threadTasks/ThreadTaskService.ts";
import * as ProjectTodoService from "./todo/ProjectTodoService.ts";
import * as T4PluginService from "./plugins/T4PluginService.ts";

const layerExternalWatchReactor = ExternalWatchReactor.layer.pipe(
  Layer.provide(ProjectionStoreV2.layer),
);
const layerThreadTaskReactor = ThreadTaskReactor.layer.pipe(Layer.provide(ProjectionStoreV2.layer));

export const makeLayer = <E, R>(database: Layer.Layer<T4Sqlite.T4Sqlite, E, R>) =>
  Layer.mergeAll(
    ProjectTodoService.layer,
    SyncedDraftService.layer,
    T4PluginService.layer,
    ActiveWaitService.layer.pipe(
      Layer.provideMerge(Layer.merge(ThreadTaskService.layer, ExternalWatchService.layer)),
    ),
  ).pipe(
    Layer.provideMerge(layerThreadTaskReactor),
    Layer.provideMerge(layerExternalWatchReactor),
    Layer.provideMerge(ActiveWaitBus.layer),
    Layer.provide(ProjectionStoreV2.layer),
    Layer.provide(database),
  );
