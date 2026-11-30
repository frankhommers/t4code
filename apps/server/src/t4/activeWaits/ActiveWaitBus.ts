import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";

const make = Effect.gen(function* () {
  const pubsub = yield* PubSub.unbounded<ThreadId>();
  return {
    notify: (subscriberThreadId: ThreadId) =>
      PubSub.publish(pubsub, subscriberThreadId).pipe(Effect.asVoid),
    subscribe: PubSub.subscribe(pubsub),
  };
});

export class ActiveWaitBus extends Context.Service<ActiveWaitBus, Effect.Success<typeof make>>()(
  "t3/t4/activeWaits/ActiveWaitBus",
) {}

export const layer = Layer.effect(ActiveWaitBus, make);
