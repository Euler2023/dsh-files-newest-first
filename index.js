/**
 * Host half of @local/files-newest-first.
 *
 * All logic lives in the Client half (`client.js`), which reads modification
 * times through the shared `workspaceFiles` Remote. This half only exists so
 * the bundle's Loader row resolves.
 */
export function apply() {}
