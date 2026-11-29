/** Why an API origin is unfit for a release build of the Android app, or null when it is fit. */
export function releaseOriginProblem(raw: string | undefined): string | null;

/** How the build script starts pnpm: the program, the arguments before pnpm's own, and whether a shell is needed. */
export function pnpmCommand(
  env?: Record<string, string | undefined>,
  platform?: string,
  node?: string,
): { file: string; prefix: string[]; shell: boolean };
