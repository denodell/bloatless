const path = require('path');
module.exports = (env, argv) => ({
  mode: argv.mode || 'development',
  entry: { main: './src/main.js', admin: './src/admin.js' },
  output: { path: path.resolve(__dirname, 'dist'), filename: '[name].[contenthash].js', chunkFilename: '[name].[contenthash].js' },
  optimization: { splitChunks: { chunks: 'all' } },
});
