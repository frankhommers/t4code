import * as Haptics from "expo-haptics";
import { Fragment, useRef, useState, type ReactNode } from "react";
import Animated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";

import { ListDivider } from "../../components/ui/ListDivider";
import { cn } from "../../lib/cn";
import { SettingsDragHandle } from "../settings/components/SettingsDragHandle";

function ReorderableRowFrame(props: {
  readonly divider: boolean;
  readonly offset: number;
  readonly lifted: boolean;
  readonly onHeight: (height: number) => void;
  readonly children: ReactNode;
}) {
  const { lifted, offset } = props;
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: lifted
          ? offset
          : withTiming(offset, { duration: 160, reduceMotion: ReduceMotion.System }),
      },
    ],
    zIndex: lifted ? 10 : 0,
  }));

  return (
    <Animated.View
      style={style}
      onLayout={(event) => props.onHeight(event.nativeEvent.layout.height)}
      className={cn("bg-grouped-card", lifted && "rounded-xl shadow-md")}
    >
      {props.divider && !lifted ? <ListDivider inset="tile" /> : null}
      {props.children}
    </Animated.View>
  );
}

export function ReorderableEnvironmentRows<T>(props: {
  readonly items: ReadonlyArray<T>;
  readonly getKey: (item: T) => string;
  readonly getLabel: (item: T) => string;
  readonly editing: boolean;
  readonly onReorder: (fromIndex: number, toIndex: number) => void;
  readonly onDraggingChange?: ((dragging: boolean) => void) | undefined;
  readonly renderRow: (
    item: T,
    controls: { readonly editing: boolean; readonly dragHandle: ReactNode },
  ) => ReactNode;
}) {
  const [drag, setDrag] = useState<{ readonly key: string; readonly translation: number } | null>(
    null,
  );
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [drops, setDrops] = useState(0);
  const lastHoverIndexRef = useRef(-1);

  if (!props.editing || props.items.length <= 1) {
    return (
      <>
        {props.items.map((item, index) => (
          <Fragment key={props.getKey(item)}>
            {index > 0 ? <ListDivider inset="tile" /> : null}
            {props.renderRow(item, { editing: false, dragHandle: null })}
          </Fragment>
        ))}
      </>
    );
  }

  const keys = props.items.map(props.getKey);
  const dropIndex = (from: number, translation: number) => {
    const step = translation > 0 ? 1 : -1;
    let to = from;
    let remaining = Math.abs(translation);
    while (to + step >= 0 && to + step < keys.length) {
      const next = heights.get(keys[to + step]!) ?? 54;
      if (next === 0 || remaining < next / 2) break;
      remaining -= next;
      to += step;
    }
    return to;
  };
  const dragFrom = drag === null ? -1 : keys.indexOf(drag.key);
  const dragTo = drag === null ? -1 : dropIndex(dragFrom, drag.translation);

  return (
    <>
      {props.items.map((item, index) => {
        const key = keys[index]!;
        const liftedHeight = drag === null ? 0 : (heights.get(drag.key) ?? 54);
        const shift =
          dragFrom === -1 || index === dragFrom
            ? 0
            : dragFrom < dragTo && index > dragFrom && index <= dragTo
              ? -liftedHeight
              : dragFrom > dragTo && index < dragFrom && index >= dragTo
                ? liftedHeight
                : 0;
        const dragHandle = (
          <SettingsDragHandle
            title={props.getLabel(item)}
            canMoveUp={index > 0}
            canMoveDown={index < props.items.length - 1}
            onStart={() => {
              lastHoverIndexRef.current = index;
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              setDrag({ key, translation: 0 });
              props.onDraggingChange?.(true);
            }}
            onMove={(translation) => {
              const nextTarget = dropIndex(index, translation);
              if (nextTarget !== lastHoverIndexRef.current) {
                lastHoverIndexRef.current = nextTarget;
                void Haptics.selectionAsync();
              }
              setDrag({ key, translation });
            }}
            onEnd={(translation, cancelled) => {
              const target = dropIndex(index, translation);
              lastHoverIndexRef.current = -1;
              setDrag(null);
              props.onDraggingChange?.(false);
              setDrops((count) => count + 1);
              if (!cancelled && target !== index) props.onReorder(index, target);
            }}
            onStep={(direction) => {
              const target = direction === "up" ? index - 1 : index + 1;
              if (target < 0 || target >= props.items.length) return;
              void Haptics.selectionAsync();
              props.onReorder(index, target);
            }}
          />
        );
        return (
          <ReorderableRowFrame
            key={`${key}:${drops}`}
            divider={index > 0}
            offset={index === dragFrom ? (drag?.translation ?? 0) : shift}
            lifted={index === dragFrom}
            onHeight={(height) =>
              setHeights((current) =>
                current.get(key) === height ? current : new Map(current).set(key, height),
              )
            }
          >
            {props.renderRow(item, { editing: true, dragHandle })}
          </ReorderableRowFrame>
        );
      })}
    </>
  );
}
