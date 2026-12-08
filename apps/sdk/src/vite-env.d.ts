/// <reference types="vite/client" />

declare const USERTOUR_APP_VERSION: string;
declare const USERTOUR_APP_MAIN_CSS: string;
declare const USERTOUR_APP_USER_TOUR_CSS: string;

/**
 * Compile-time build-mode flag injected by the SDK's vite.config.ts:
 * `true` for the dev server and build:dev, `false` for the two production
 * builds, where the branch it guards is statically removed.
 */
declare const __USERTOUR_DEV__: boolean;

/**
 * Dev-only endpoint fallbacks from apps/sdk/.env (see vite.config.ts and
 * src/core/usertour-env.ts). Declared here for TypeScript; the identifier
 * exists ONLY in dev-server / build:dev outputs — production builds never
 * define it, and the __USERTOUR_DEV__ branch referencing it is removed by
 * dead code elimination.
 */
declare const __USERTOUR_DEV_ENV__: { WS_URI?: string; ASSETS_URI?: string } | undefined;
