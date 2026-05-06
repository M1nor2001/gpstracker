const { withAppBuildGradle } = require('@expo/config-plugins');

module.exports = function withFixBuildGradle(config) {
  return withAppBuildGradle(config, (config) => {
    config.modResults.contents = config.modResults.contents.replace(
      /[ \t]*enableBundleCompression\s*=\s*\S+[ \t]*\r?\n/g,
      ''
    );
    return config;
  });
};
