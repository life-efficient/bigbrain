import fs from 'node:fs/promises';

const threeForceGraphParticleTeardownGuard = {
  name: 'three-forcegraph-particle-teardown-guard',
  setup(buildContext) {
    buildContext.onLoad({ filter: /three-forcegraph[\\/]dist[\\/]three-forcegraph\.mjs$/ }, async ({ path: modulePath }) => {
      const source = await fs.readFile(modulePath, 'utf8');
      const unsafeTeardown = 'singlePhotonsObj.parent.remove(singlePhotonsObj);';
      if (!source.includes(unsafeTeardown)) {
        throw new Error(`Expected three-forcegraph particle teardown was not found in ${modulePath}`);
      }
      return {
        contents: source.replace(
          unsafeTeardown,
          'singlePhotonsObj.parent?.remove(singlePhotonsObj);',
        ),
        loader: 'js',
      };
    });
  },
};

export function dashboardBuildOptions(entryPoint, outfile, { development = false } = {}) {
  return {
    entryPoints: [entryPoint],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    outfile,
    sourcemap: development ? 'inline' : false,
    minify: !development,
    jsx: 'automatic',
    target: ['es2022'],
    plugins: [threeForceGraphParticleTeardownGuard],
  };
}
