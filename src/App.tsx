// The window frame (docs/ux.md §2): titlebar 32, pane area, bottom row 20, plus the hosts every
// feature relies on (dialogs, toasts, overlays, the live region).
import { PaneTree } from "./panes/PaneTree";
import { BottomRow } from "./shell/BottomRow";
import { OverlayHost } from "./shell/OverlayHost";
import { Titlebar } from "./shell/Titlebar";
import { DialogHost, GlyphSprite, LiveRegion, ToastHost } from "./ui";

export default function App() {
  return (
    <>
      <GlyphSprite />
      <div className="app">
        <Titlebar />
        <main className="app-main">
          <PaneTree />
        </main>
        <BottomRow />
      </div>
      <OverlayHost />
      <DialogHost />
      <ToastHost />
      <LiveRegion />
    </>
  );
}
