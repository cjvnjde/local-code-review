import { Group, Panel, Separator } from "react-resizable-panels";
import { GripVertical } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "./button.tsx";

export const ResizablePanel = Panel;
export function ResizablePanelGroup({
  className,
  ...props
}: ComponentProps<typeof Group>) {
  return <Group className={cn("min-h-0 min-w-0", className)} {...props} />;
}
/**
 * The library orders separators among panels by `offsetLeft`. A handle centred with equal negative
 * margins sits 6px before a pane that is opening from zero width, and a registration in that moment
 * leaves the handle outside its panes: it stops resizing until something registers again. So the
 * handle's layout box overlaps only its wide neighbour, the one named here, and a transform, which
 * `offsetLeft` ignores, centres it on the boundary.
 */
export function ResizableHandle({
  className,
  overlaps,
  ...props
}: ComponentProps<typeof Separator> & { overlaps: "next" | "previous" }) {
  return (
    <Separator
      className={cn(
        overlaps === "next"
          ? "-mr-3 -translate-x-1.5"
          : "-ml-3 translate-x-1.5",
        "group relative z-20 flex w-3 shrink-0 cursor-col-resize items-center justify-center bg-transparent outline-none after:pointer-events-none after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-border after:transition-colors hover:after:bg-primary/60 focus-visible:after:bg-primary data-[separator=active]:after:bg-primary motion-reduce:after:transition-none",
        className,
      )}
      {...props}
    >
      <span
        className="relative z-10 flex h-7 w-3 shrink-0 items-center justify-center rounded-sm border bg-card text-muted-foreground opacity-0 transition-opacity duration-[140ms] group-hover:opacity-100 group-focus-visible:opacity-100 group-data-[separator=active]:opacity-100 motion-reduce:transition-none"
        aria-hidden="true"
      >
        <GripVertical className="size-3" />
      </span>
    </Separator>
  );
}
