/**
 * Which Chromium permission requests the app grants. The renderer only ever
 * needs the microphone (Whisper dictation), and only for the bundled UI;
 * everything else, and any other origin, is denied.
 */
export function allowPermission(
  permission: string,
  requestingUrl: string,
  appUrl: string,
  mediaTypes: readonly string[] = [],
): boolean {
  if (requestingUrl.split("#")[0] !== appUrl) return false;
  if (permission !== "media") return false;
  return mediaTypes.length > 0 && mediaTypes.every((t) => t === "audio");
}
