// Replaced at build time by the Vite config with the short git commit.
declare const __CASTMILL_GIT_COMMIT__: string | undefined;

/** The git commit this player was built from, e.g. abcd1234. */
export const BUILD_COMMIT: string | undefined =
  typeof __CASTMILL_GIT_COMMIT__ === 'string' && __CASTMILL_GIT_COMMIT__
    ? __CASTMILL_GIT_COMMIT__
    : undefined;
