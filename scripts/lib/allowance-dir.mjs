/** The one directory used by both the size-budget gate and release compiler. */
export const ALLOWANCE_DIR = "size-allowances.d";

const WINDOWS_DEVICE_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

export function isReservedAllowanceName(name) {
  return typeof name === "string" && name.toLowerCase() === "readme.md";
}

/** Portable direct-child fragment names accepted by both readers. */
export function isSafeAllowanceName(name) {
  return (
    typeof name === "string" &&
    name.toLowerCase().endsWith(".md") &&
    !WINDOWS_DEVICE_NAME.test(name) &&
    !/[<>:"/\\|?*]/.test(name) &&
    !/\p{Cf}/u.test(name) &&
    !/[. ]$/.test(name) &&
    [...name].every((character) => {
      const code = character.charCodeAt(0);
      return code > 31 && code !== 127;
    })
  );
}

/**
 * Why the release compiler cannot retire the merged path `path` from the
 * fragment directory `dirname` (`size-allowances.d`, `pr-notes`): `"path"`
 * when it is not a direct child of `dirname`, `"filename"` when its name is
 * neither the reserved `README.md` nor a safe `.md` name, or `null` when it
 * can. The one rule both the release step and the PR-time `pr-notes/` check
 * apply (#5308, INV-SSOT).
 */
export function retirablePathProblem(path, dirname) {
  const parts = typeof path === "string" ? path.split("/") : [];
  if (parts.length !== 2 || parts[0] !== dirname) return "path";
  return isReservedAllowanceName(parts[1]) || isSafeAllowanceName(parts[1]) ? null : "filename";
}
