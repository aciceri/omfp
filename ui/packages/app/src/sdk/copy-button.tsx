/** UI-2198. Confirm on the pressed control so rapid copies never hide the next touch target. */
import { Icon, IconButton, Tooltip, TooltipTrigger } from "@omfp/kit";
import { useEffect, useState } from "react";
import { useClock } from "./clock.ts";

export function CopyButton({
  label,
  icon,
  copy,
  ...props
}: {
  label: string;
  icon: "copy";
  copy: (confirm: () => void) => Promise<void>;
  className?: string;
}) {
  const clock = useClock();
  const [receipt, setReceipt] = useState(0);
  useEffect(() => {
    if (receipt !== 0) return clock.every(1600, () => setReceipt(0));
    return undefined;
  }, [clock, receipt]);
  return (
    <TooltipTrigger delay={300}>
      <IconButton
        {...props}
        label={label}
        data-copied={receipt !== 0 || undefined}
        icon={<Icon name={receipt === 0 ? icon : "check"} />}
        onPress={() => void copy(() => setReceipt((previous) => previous + 1))}
      />
      <Tooltip>{label}</Tooltip>
    </TooltipTrigger>
  );
}
