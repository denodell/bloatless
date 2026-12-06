# Test fixtures

`vite-app` is a small app with known problems planted in it, used by the end-to-end tests. A barrel file pulls chart.js into the first load, a normal import undoes a lazy load, and moment and lodash load up front. It has Sonda set up, and `puppeteer-core` for the browser check.

```sh
cd fixtures/vite-app && npm install
```

The end-to-end tests skip the fixture when it isn't installed. The browser test also needs Google Chrome.
