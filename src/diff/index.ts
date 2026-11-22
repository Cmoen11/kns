// Feature stub (docs/plan-features.md §2.8). Owner: D.
// A1 registered a Placeholder for each view kind of this feature; the owner replaces it with the
// real view, registers its actions and status hook, and empties its array in src/features.pending.ts.
import { registerView } from "../foundation";

const placeholder = () => import("../views/Placeholder");

export function register(): void {
  registerView({ kinds: ["diff"], component: placeholder });
}
