# Test fixtures

Two small apps with known problems planted in them, used by the end-to-end tests. Both share the same source: a barrel file that pulls chart.js into the first load, a lazy load that a normal import undoes, moment, lodash, and two versions of date-fns.

```sh
cd fixtures/vite-app && npm install
cd ../webpack-app && npm install
```

The end-to-end tests skip any fixture that isn't installed.
