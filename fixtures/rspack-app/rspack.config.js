const path = require('path');
module.exports = {
  entry: { main: './src/main.js', admin: './src/admin.js' },
  output: { path: path.resolve(__dirname, 'dist'), filename: '[name].[contenthash].js', chunkFilename: '[name].[contenthash].js' },
  optimization: { splitChunks: { chunks: 'all' } },
};
