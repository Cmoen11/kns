import type { IncidentBackend } from "../types";
import { call } from "./call";

export const incidentTauri: IncidentBackend = {
  incidentMask: (data) => call("incident_mask", { data }),
  incidentOpen: () => call("incident_open"),
  incidentSave: (data) => call("incident_save", { data }),
};
