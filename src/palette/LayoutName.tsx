// Titlebar item: the name of the saved layout on screen, with a mark once it was edited (§7.2).
import { useWorkspace } from "../foundation";
import { useFav } from "./favourites/store";

export function LayoutName() {
  const id = useWorkspace((ws) => ws?.layoutId);
  const dirty = useWorkspace((ws) => ws?.dirty === true);
  const name = useFav((s) => (id ? s.layouts.find((l) => l.id === id)?.name : undefined));
  if (!name) return null;
  return (
    <span className="t-ui" title={dirty ? "Layout, edited since it was saved" : "Layout"}>
      {name}
      {dirty ? " (edited)" : ""}
    </span>
  );
}
