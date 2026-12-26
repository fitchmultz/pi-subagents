export const EDIT_TOOLS = new Set(["edit", "write", "replace_text", "write_files", "apply_patch"]);

// Pi passes the same validated input through tool_call and tool_result.
// Keep the submitted command separate from native shell registration.
const submitted = new WeakMap<object, string>();

export function rememberShellCommand(input: object, command: string): void {
  submitted.set(input, command);
}

export function submittedCommand(input: object): unknown {
  return submitted.get(input) ?? ("command" in input ? input.command : undefined);
}
