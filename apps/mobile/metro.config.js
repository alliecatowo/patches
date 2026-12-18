const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

config.resolver.resolveRequest = (context, moduleName, platform) => {
  try {
    return context.resolveRequest(context, moduleName, platform);
  } catch (error) {
    const expectedPath = path.resolve(path.dirname(context.originModulePath), moduleName);
    // ESM source imports name the eventual .js files. Only retry uncompiled
    // app sources, leaving genuine JavaScript files and dependencies alone.
    const sourceRoot = path.join(__dirname, 'src') + path.sep;
    const isMissingRelativeJsModule =
      expectedPath.startsWith(sourceRoot) &&
      (context.originModulePath === path.join(__dirname, 'index.ts') ||
        context.originModulePath.startsWith(sourceRoot)) &&
      error?.constructor?.name === 'FailedToResolvePathError' &&
      error.candidates?.file?.filePathPrefix === expectedPath &&
      moduleName.endsWith('.js') &&
      (moduleName.startsWith('./') || moduleName.startsWith('../'));

    if (!isMissingRelativeJsModule) throw error;

    try {
      const withoutJsExtension = moduleName.slice(0, -3);
      return context.resolveRequest(context, withoutJsExtension, platform);
    } catch {
      // Keep Metro's original error for the specifier as written.
      throw error;
    }
  }
};

module.exports = config;
