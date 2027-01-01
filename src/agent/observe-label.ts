export const FIELD_SEPARATOR = " · ";

/** Observation activity is the phase followed by the running tool names. */
export function activityFields(label: string): readonly string[] {
  const fields = label.split(FIELD_SEPARATOR).filter((field) => field !== "");
  return fields[0] === "tool" && fields.length > 1 ? fields.slice(1) : fields;
}
