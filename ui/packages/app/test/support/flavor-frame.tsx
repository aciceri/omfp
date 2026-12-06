/** A frame with the flavor's shell controls preloaded for synchronous layout tests. */

import { useMemo } from "react";
import AreasWidget from "../../../flavor/src/widgets/areas/index.tsx";
import ViewsWidget from "../../../flavor/src/widgets/views/index.tsx";
import { Frame as CoreFrame, type FrameProps } from "../../src/frame/frame.tsx";
import type { WidgetComponent } from "../../src/sdk/index.ts";
import { BUILTIN_WIDGETS } from "../../src/view/registry.ts";

/** Uses the real widgets without an async import in tests that don't exercise module loading. */
export function Frame({ registry = BUILTIN_WIDGETS, ...props }: FrameProps) {
  const withControls = useMemo(
    () => new Map<string, WidgetComponent>([...registry, ["omfp:views", ViewsWidget], ["omfp:areas", AreasWidget]]),
    [registry],
  );
  return <CoreFrame {...props} registry={withControls} />;
}
