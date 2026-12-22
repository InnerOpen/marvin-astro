import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    types: 'src/types.ts',
    siteUsers: 'src/siteUsers.ts',
    siteUsersClient: 'src/siteUsersClient.ts',
    siteUsersPages: 'src/siteUsersPages.ts',
    siteUsersDev: 'src/siteUsersDev.ts',
    'renderers/index': 'src/renderers/index.ts',
  },
  outDir: 'dist',
  format: ['esm'],
  dts: true,
  clean: true,
  // The dev runner loads Vite from the site (Astro brings it): never bundled into this package.
  external: ['vite'],
  sourcemap: true,
});
