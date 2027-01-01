// Safe SVGO 4 settings:  npx svgo@4 --config scripts/svgo.config.mjs -i art.svg -o art.min.svg
// Default preset keeps viewBox and <title>, but shortens ids to a, b, c - which
// collide when several SVGs are inlined in one page - and strips layer ids.
export default {
  multipass: true,
  floatPrecision: 2,
  plugins: [
    { name: 'preset-default', params: { overrides: { cleanupIds: false } } },
    'prefixIds', // prefixes with the file name
  ],
};
