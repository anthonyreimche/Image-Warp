// Lets node run the TypeScript sources directly (--experimental-strip-types):
// they import their siblings without an extension, as the bundler allows. A
// query (`./persistence.ts?reload`) loads a fresh copy of a module, which is
// how a test stands in for an app reload.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (/^\.\.?\//.test(specifier) && !/\.[cm]?[jt]s(\?.*)?$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});
