import { StateEffect, StateField } from '@codemirror/state';

// CodeMirror only accepts block decorations from state fields, and a field
// cannot see DOM focus, so focus is mirrored into state by the host.
export const setFocus = StateEffect.define<boolean>();
export const focusField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setFocus)) return e.value;
    return value;
  },
});
