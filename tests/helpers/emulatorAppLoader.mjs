// register() runs this hook in a separate realm; the stub itself executes in
// the importing application's realm, where __I25_DB__ has been installed.
const stubURL = new URL('./emulatorAppStub.mjs', import.meta.url).href;
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (resolved.url.endsWith('/src/firebase.js') || resolved.url.endsWith('/src/app.js')) {
    return { url: stubURL, shortCircuit: true };
  }
  return resolved;
}
