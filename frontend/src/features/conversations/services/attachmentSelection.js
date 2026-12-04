export const MAX_ATTACHMENTS = 13;
const collator = new Intl.Collator(["ru", "en"], { numeric: true, sensitivity: "base" });

// Sort only the current picker/drop event, never previously queued entries.
export function sortAddedFiles(files) {
  return Array.from(files).sort((a, b) => collator.compare(a.name, b.name));
}
