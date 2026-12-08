import { UserTourTypes } from '@usertour/types';
import { window } from '../utils/globals';

/**
 * Endpoint configuration resolved for ONE init() round and frozen for its
 * whole lifetime (see resolveSdkEnv). Nothing in the SDK reads
 * `window.USERTOURJS_ENV_VARS` after init() returns: a host swapping the global
 * mid-session must not move a delayed stylesheet load or a socket reconnect.
 * reset() drops the active config; the next init() re-reads the global.
 */
export interface SdkEnv {
  /** Absolute http(s)/ws(s) URL (origin + optional path prefix) for the socket. */
  wsUri: string;
  /** Absolute http(s) URL (origin + optional path prefix) for SDK assets. */
  assetsUri: string;
}

export type SdkEnvKey = 'WS_URI' | 'ASSETS_URI';

type AbsoluteUrlOptions = {
  key: SdkEnvKey;
  /** Protocol schemes accepted for this field. */
  protocols: ReadonlySet<string>;
  /** Whether relative references are allowed (dev .env fallbacks only). */
  allowRelative: boolean;
  /** Page origin used both as the default and to resolve relative dev values. */
  pageOrigin: string;
};

const WS_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);
const ASSETS_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * Read the host-provided override. Only an own property on
 * USERTOURJS_ENV_VARS counts; anything else (missing global, null, a value up
 * the prototype chain) reads as "unset", which then falls back to the default.
 */
const readEnvVar = (key: SdkEnvKey): unknown => {
  const w: UserTourTypes.WindowWithUsertour | undefined =
    typeof window === 'undefined' ? undefined : (window as UserTourTypes.WindowWithUsertour);
  const envVars = w?.USERTOURJS_ENV_VARS;
  if (
    !envVars ||
    typeof envVars !== 'object' ||
    !Object.prototype.hasOwnProperty.call(envVars, key)
  ) {
    return undefined;
  }
  return (envVars as Record<string, unknown>)[key];
};

/**
 * Read the DEV-build fallback injected by vite.config.ts. The global only
 * exists in `vite` dev-server and `build:dev` outputs; production builds get
 * `if (__USERTOUR_DEV__)` compiled to `if (false)` and stripped by the
 * minifier in both pipelines, so no build-time endpoint can reach a /sdk/
 * artifact.
 */
const readDevFallback = (key: SdkEnvKey): unknown => {
  if (!__USERTOUR_DEV__) {
    return undefined;
  }
  const devEnv: Record<string, string> | undefined =
    typeof __USERTOUR_DEV_ENV__ !== 'undefined' ? __USERTOUR_DEV_ENV__ : undefined;
  return devEnv?.[key];
};

/** The raw value for a field: host override first, dev-build fallback second. */
const readRawValue = (key: SdkEnvKey): unknown => {
  const hostValue = readEnvVar(key);
  if (hostValue !== undefined) {
    return hostValue;
  }
  return readDevFallback(key);
};

/**
 * Validate one configured field.
 *
 * Rules (the release contract for self-hosted installs):
 *  - unset (nullish) or an empty/whitespace-only string means "use the
 *    default", never an error;
 *  - a host-provided value must be a string that parses as an ABSOLUTE URL
 *    with an accepted scheme — relative paths are rejected in production
 *    because a production SDK has no build-time origin to resolve them against;
 *  - dev .env fallbacks may be relative and resolve against the page origin;
 *  - the URL's path prefix is preserved verbatim (trailing slashes trimmed),
 *    so `https://host/tunnel/` keeps `/tunnel`.
 */
const resolveField = (
  key: SdkEnvKey,
  defaultValue: string,
  options: AbsoluteUrlOptions,
): string => {
  const raw = readRawValue(key);
  if (raw === undefined || raw === null) {
    return defaultValue;
  }
  // A non-string value can never be a URL; an empty or whitespace-only string
  // is the documented "use the default" spelling — neither is an error.
  if (typeof raw !== 'string') {
    throw new Error(
      `usertour.init(): USERTOURJS_ENV_VARS.${key} must be an absolute URL string or omitted; received ${safeDescribe(raw)}`,
    );
  }
  if (raw.trim() === '') {
    return defaultValue;
  }

  const isAbsolute = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(raw);
  if (!isAbsolute && !options.allowRelative) {
    throw new Error(
      `usertour.init(): USERTOURJS_ENV_VARS.${key} must be an absolute URL (${describeProtocols(options.protocols)}); relative values are not allowed; received ${safeDescribe(raw)}`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw, options.pageOrigin);
  } catch {
    throw new Error(
      `usertour.init(): USERTOURJS_ENV_VARS.${key} must be an absolute URL (${describeProtocols(options.protocols)}); received ${safeDescribe(raw)}`,
    );
  }

  if (isAbsolute && !options.protocols.has(parsed.protocol)) {
    throw new Error(
      `usertour.init(): USERTOURJS_ENV_VARS.${key} has an unsupported protocol "${parsed.protocol}"; expected ${describeProtocols(options.protocols)}; received ${safeDescribe(raw)}`,
    );
  }

  // Keep origin + path prefix; query/hash have no meaning for either endpoint
  // and would corrupt path concatenation (CSS) and the Socket.IO handshake.
  const pathPrefix = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathPrefix}`;
};

const describeProtocols = (protocols: ReadonlySet<string>): string => {
  return [...protocols].map((protocol) => protocol.replace(':', '')).join(', ');
};

const safeDescribe = (value: unknown): string => {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

/**
 * Resolve and validate the endpoint configuration for an init() round.
 *
 * Defaults, applied per field when unset/empty:
 *  - WS_URI     -> current page origin (`window.location.origin`)
 *  - ASSETS_URI -> `<current page origin>/sdk`
 *
 * Throws synchronously when either field is set to something that is not a
 * valid absolute URL for its field; the caller aborts init() before any
 * connection or asset request is made. Never performs I/O itself.
 */
export const resolveSdkEnv = (): SdkEnv => {
  // The SDK runs in a browser page; the rest of the SDK (socket transport,
  // DOM) assumes window.location unconditionally. No synthetic origin here —
  // that would ship a build-time endpoint literal.
  const currentOrigin = window?.location?.origin;
  if (!currentOrigin) {
    throw new Error(
      'usertour.init(): the Usertour.js SDK requires a browser window with a location to resolve its endpoints',
    );
  }
  const isDevBuild = Boolean(__USERTOUR_DEV__);

  const wsUri = resolveField('WS_URI', currentOrigin, {
    key: 'WS_URI',
    protocols: WS_PROTOCOLS,
    allowRelative: isDevBuild,
    pageOrigin: currentOrigin,
  });
  const assetsUri = resolveField('ASSETS_URI', `${currentOrigin}/sdk`, {
    key: 'ASSETS_URI',
    protocols: ASSETS_PROTOCOLS,
    allowRelative: isDevBuild,
    pageOrigin: currentOrigin,
  });

  return { wsUri, assetsUri };
};

// === Active init-round configuration ========================================
// Module-level holder, written only by activateSdkEnv() from UsertourCore's
// init() path and cleared by resetSdkEnv(). Every delayed consumer (CSS load,
// socket reconnect) reads the frozen snapshot, never the live window global.
let activeEnv: SdkEnv | undefined;

/** Store the validated config selected by the current init() round. */
export const activateSdkEnv = (env: SdkEnv): void => {
  activeEnv = { wsUri: env.wsUri, assetsUri: env.assetsUri };
};

/** Forget the active config on reset(); no stale round may keep serving URLs. */
export const resetSdkEnv = (): void => {
  activeEnv = undefined;
};

/** Whether an init() round has selected a config that has not been reset. */
export const hasActiveSdkEnv = (): boolean => activeEnv !== undefined;

/** The version built into this bundle; injected as a string constant by Vite. */
export const getSdkVersion = (): string | undefined => {
  return typeof USERTOUR_APP_VERSION !== 'undefined' ? USERTOUR_APP_VERSION : undefined;
};

/**
 * Absolute URL of the main host-page stylesheet for the ACTIVE init round.
 * Called only while UI initialization is permitted (post-init, pre-reset).
 */
export const getMainCss = (): string => {
  const mainCss =
    typeof USERTOUR_APP_MAIN_CSS !== 'undefined' ? USERTOUR_APP_MAIN_CSS : '/css/index.css';
  return joinAssetPath(getActiveSdkEnv().assetsUri, mainCss);
};

/**
 * Absolute URL of the widget stylesheet injected into content frames for the
 * ACTIVE init round.
 */
export const getUserTourCss = (): string => {
  const userTourCss =
    typeof USERTOUR_APP_USER_TOUR_CSS !== 'undefined'
      ? USERTOUR_APP_USER_TOUR_CSS
      : '/css/usertour.css';
  return joinAssetPath(getActiveSdkEnv().assetsUri, userTourCss);
};

/** The frozen config of the active init() round; throws if called pre-init. */
const getActiveSdkEnv = (): SdkEnv => {
  if (!activeEnv) {
    throw new Error('Usertour SDK endpoints are used before usertour.init() resolved them');
  }
  return activeEnv;
};

/**
 * Concatenate an asset base (no trailing slash) with a versioned CSS path
 * (leading slash) without producing a double slash or dropping the prefix.
 */
const joinAssetPath = (assetsUri: string, cssPath: string): string => {
  const base = assetsUri.replace(/\/+$/, '');
  const suffix = cssPath.startsWith('/') ? cssPath : `/${cssPath}`;
  return `${base}${suffix}`;
};
