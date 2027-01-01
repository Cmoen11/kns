// Two anonymous HTTP requests. Rust resolves the cluster side from a running kns forward.
export interface DuelRequest {
  context: string;
  forwardId: string;
  localPort: number;
  path: string;
}

export type DuelSample = { elapsedMs: number } & (
  | { error: string }
  | { status: number; bytes: number; body: string; redactions: number }
);

export interface DuelResult {
  cluster: DuelSample;
  local: DuelSample;
}

export interface DuelBackend {
  duelGet(req: DuelRequest): Promise<DuelResult>;
  duelSave(req: DuelRequest, ignore: string, remove: boolean): Promise<void>;
}
