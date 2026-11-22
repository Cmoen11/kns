// Mock of the native save dialog that Rust opens (tauri-plugin-dialog) for env export and pack save.
// No window.confirm/prompt: it resolves a fake path, or null when the next answer was set to
// cancel (`window.__knsMock.saveDialog("cancel")`, dev only).

let next: "save" | "cancel" = "save";

/** The next mock save dialog answers this, once. */
export function setNextSaveDialog(answer: "save" | "cancel"): void {
  next = answer;
}

export function mockSaveDialog(defaultName: string): Promise<string | null> {
  const answer = next;
  next = "save";
  return new Promise((r) => setTimeout(() => r(answer === "cancel" ? null : `C:\\Users\\mock\\work\\${defaultName}`), 150));
}
