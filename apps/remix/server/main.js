/**
 * This is the main entry point for the server which will launch the RR7 application
 * and spin up auth, api, etc.
 *
 * Note:
 *  This file will be copied to the build folder during build time.
 *  Running this file will not work without a build.
 */
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import handle from 'hono-react-router-adapter/node';
import { getAllowedActionOrigins } from './hono/server/allowed-action-origins.js';
import { getLoadContext } from './hono/server/load-context.js';
import server from './hono/server/router.js';
import * as build from './index.js';

// Sentry (DEV-2839) is initialized inside `server/router.ts` (no-op when
// SENTRY_DSN is unset -- see `./hono/server/sentry.js`, compiled from
// apps/remix/server/sentry.ts, for the SDK-choice rationale). The `import
// server from './hono/server/router.js'` above already evaluates that
// module -- and its module-top-level `initServerSentry()` call -- before
// any code below runs, so a second call here would be redundant.

server.use(
  serveStatic({
    root: 'build/client',
    onFound: (path, c) => {
      if (path.startsWith('build/client/assets')) {
        // Hard cache assets with hashed file names.
        c.header('Cache-Control', 'public, immutable, max-age=31536000');
      } else {
        // Cache with revalidation for rest of static files.
        c.header('Cache-Control', 'public, max-age=0, stale-while-revalidate=86400');
      }
    },
  }),
);

const handler = handle({ ...build, allowedActionOrigins: getAllowedActionOrigins() }, server, { getLoadContext });

const port = parseInt(process.env.PORT || '3000', 10);

serve({ fetch: handler.fetch, port });
