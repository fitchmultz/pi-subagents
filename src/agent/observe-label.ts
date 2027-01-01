import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export const FIELD_SEPARATOR = " · ";

/** Observation activity is the phase followed by the running tool names. */
export function activityFields(label: string): readonly string[] {
  const fields = label.split(FIELD_SEPARATOR).filter((field) => field !== "");
  return fields[0] === "tool" && fields.length > 1 ? fields.slice(1) : fields;
}

/** Keep metadata fields whole; only the primary label may be shortened. */
export function fitLabel(
  primary: string,
  fields: readonly string[],
  width: number,
  separator: string,
): string {
  let text = truncateToWidth(primary, width, "…");
  let remaining = width - visibleWidth(text);
  const separatorWidth = visibleWidth(separator);
  for (const field of fields) {
    const used = separatorWidth + visibleWidth(field);
    if (used <= remaining) {
      text += separator + field;
      remaining -= used;
    }
  }
  return text;
}
