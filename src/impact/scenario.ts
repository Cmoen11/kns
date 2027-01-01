import type { ObjectRef } from "../types";

export type Scenario = { change: "delete" | "edit" } | { change: "scale"; replicas: number };

export const scalable = (ref: ObjectRef): boolean =>
  (ref.gvr.group === "apps" && ["deployments", "replicasets", "statefulsets"].includes(ref.gvr.resource)) ||
  (ref.gvr.group === "" && ref.gvr.resource === "replicationcontrollers");

export function parseScenario(ref: ObjectRef, args: readonly string[], hasReview: boolean): Scenario | string {
  const [change = hasReview ? "edit" : "delete", n] = args;
  if (change === "scale") {
    if (!scalable(ref)) return "Select a Deployment, StatefulSet, ReplicaSet or ReplicationController to simulate scaling";
    if (args.length !== 2 || !/^\d+$/.test(n) || Number(n) > 2147483647) return "Use :whatif scale <replicas> with a non-negative whole number";
    return { change, replicas: Number(n) };
  }
  if (args.length > 1 || (change !== "edit" && change !== "delete")) return "Use :whatif delete, :whatif scale <replicas> or :whatif edit in Review";
  if (change === "edit") {
    if (!hasReview) return "Use :whatif in the YAML review pane to preview an edit";
    if (!ref.gvr.group && ref.gvr.resource === "secrets") return "Secret edits are excluded from previews";
  }
  return { change };
}
