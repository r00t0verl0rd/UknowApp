export function normalizeMessengerId(value) {
  return value.replace(/\s/g, "");
}

// Update the DOM even when the cleaned value equals the previous signal.
// Keep the cursor at the same digit when editing in the middle.
export function cleanMessengerIdInput(input) {
  const raw = input.value;
  const clean = normalizeMessengerId(raw);
  if (raw !== clean) {
    const start = input.selectionStart;
    const end = input.selectionEnd;
    input.value = clean;
    if (start !== null && end !== null) {
      input.setSelectionRange(
        normalizeMessengerId(raw.slice(0, start)).length,
        normalizeMessengerId(raw.slice(0, end)).length,
      );
    }
  }
  return clean;
}
