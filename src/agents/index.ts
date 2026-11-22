// Feature stub (docs/plan-features.md §2.8). Owner: H1 (agents view, :mcp), H2 (proposals, show).
// A1 registered a Placeholder for each view kind of this feature; the owner replaces it with the
// real view, registers its actions and status hook, and empties its array in src/features.pending.ts.
import { registerView } from "../foundation";

const placeholder = () => import("../views/Placeholder");

export function register(): void {
  registerView({ kinds: ["agents"], component: placeholder });
}
