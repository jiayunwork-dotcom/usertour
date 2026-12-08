import type { UserTourTypes } from '@usertour/types';
import { loadStylesheet } from '@/utils/loader';

// Must match SDK_ASSETS_PREFIX in ../vite.config.ts.
const SDK_ASSETS_PREFIX = '/sdk-dist';

// Must match the define block in ../vite.config.ts: the versioned CSS paths
// the production build injects as USERTOUR_APP_*. The gallery is a dev-only
// host and never runs an init() round, so it resolves stylesheet URLs itself
// instead of going through the SDK's active-round env helpers (which throw
// before usertour.init()).
declare const USERTOUR_APP_MAIN_CSS: string;
declare const USERTOUR_APP_USER_TOUR_CSS: string;

/**
 * Points the SDK's asset resolution at the gallery's copy of the built CSS —
 * the same knob a self-hosted install turns (USERTOURJS_ENV_VARS.ASSETS_URI).
 */
export const configureSdkEnv = () => {
  (window as UserTourTypes.WindowWithUsertour).USERTOURJS_ENV_VARS = {
    ASSETS_URI: `${window.location.origin}${SDK_ASSETS_PREFIX}`,
  };
};

/** Absolute URL of the built main stylesheet on this gallery origin. */
const getGalleryCssUrl = (cssPath: string): string => {
  return `${window.location.origin}${SDK_ASSETS_PREFIX}${cssPath}`;
};

/** Loads the host-page stylesheet exactly the way the SDK does on a customer page. */
export const loadHostStylesheet = async () => {
  const cssFile = getGalleryCssUrl(
    typeof USERTOUR_APP_MAIN_CSS !== 'undefined' ? USERTOUR_APP_MAIN_CSS : '/css/index.css',
  );
  if (!(await loadStylesheet(cssFile, document))) {
    throw new Error(`Failed to load ${cssFile}`);
  }
};

/**
 * Absolute URL of the widget stylesheet the SDK would inject into a content
 * frame for the active round. Gallery-only: the real SDK derives this inside
 * an init() round; the gallery has no round, so it builds the same URL locally.
 */
export const getGalleryUserTourCss = (): string => {
  return getGalleryCssUrl(
    typeof USERTOUR_APP_USER_TOUR_CSS !== 'undefined'
      ? USERTOUR_APP_USER_TOUR_CSS
      : '/css/usertour.css',
  );
};
