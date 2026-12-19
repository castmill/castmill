// Node 25+ defines a global localStorage that is undefined unless Node runs
// with --localstorage-file. Vitest's jsdom environment keeps that Node global,
// so tests would not get jsdom's Storage. Restore jsdom's when it is missing.
const dom = (globalThis as { jsdom?: { window: Window } }).jsdom;
if (dom && !globalThis.localStorage) {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get: () => dom.window.localStorage,
  });
}
