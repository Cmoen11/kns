// Portable evidence has no actions, credentials or active references. Mirror: incident.rs.
export interface IncidentRow {
  /** Epoch ms, zero for an untimed snapshot. */
  at: number;
  source: string;
  body: string;
}
export interface IncidentPanel {
  title: string;
  filter: string;
  rows: IncidentRow[];
}
export interface Incident {
  version: 1;
  title: string;
  context: string;
  at: number;
  redactions: number;
  panels: IncidentPanel[];
}
export interface IncidentBackend {
  incidentMask(data: Incident): Promise<Incident>;
  incidentOpen(): Promise<Incident | null>;
  incidentSave(data: Incident): Promise<boolean>;
}
