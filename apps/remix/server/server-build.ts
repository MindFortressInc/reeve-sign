import type { ServerBuild } from 'react-router';

import { getAllowedActionOrigins } from './allowed-action-origins';

/** Not in main.js: that file only runs after a build, so no test can import it. */
export const withAllowedActionOrigins = (build: ServerBuild): ServerBuild => ({
  ...build,
  allowedActionOrigins: getAllowedActionOrigins(),
});
