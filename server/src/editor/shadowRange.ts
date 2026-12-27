/** Gives a shadow root `createRange`, which y-prosemirror calls on the root its editor is in. */
export function addCreateRange(shadow: ShadowRoot): void {
  Object.assign(shadow, { createRange: () => document.createRange() });
}
