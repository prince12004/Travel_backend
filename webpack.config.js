// Bundles the workspace packages (@travel/*, TypeScript source) into the server build;
// everything else stays in node_modules.
const nodeExternals = require("webpack-node-externals");
const path = require("path");

module.exports = (options) => ({
  ...options,
  externals: [
    nodeExternals({ allowlist: [/^@travel\//] }),
    nodeExternals({ modulesDir: path.resolve(__dirname, "../../node_modules"), allowlist: [/^@travel\//] }),
  ],
  resolve: { ...options.resolve, extensions: [".ts", ".js", ".json"] },
});
