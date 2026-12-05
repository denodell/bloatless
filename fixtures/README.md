# Test fixtures

Small apps with known problems planted in them, used by the end-to-end tests.

- `vite-app`: a barrel file that pulls chart.js into the first load, a lazy load that a normal import undoes, moment, lodash, two versions of date-fns, core-js polyfills, and an image inlined into JavaScript. It also has `puppeteer-core` for the browser check.
- `webpack-app`: the same source built with webpack, plus a second entry point. webpack bundles all of moment's languages.
- `rspack-app`: the webpack app's source, built with Rspack.
- `rsbuild-app`: the same source, built with Rsbuild and a TypeScript config.

```sh
cd fixtures/vite-app && npm install
cd ../webpack-app && npm install
cd ../rspack-app && npm install
cd ../rsbuild-app && npm install
```

The end-to-end tests skip any fixture that isn't installed. The browser test also needs Google Chrome.
