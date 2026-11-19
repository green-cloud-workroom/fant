// Both production entry points resolve here. Never initialize a Firebase app.
if (!globalThis.__I25_DB__) throw new Error('I25 emulator DB must be installed before importing src');
export const __I25_STUB__ = true;
export const db = globalThis.__I25_DB__;
export const auth = { currentUser: { uid: 'office' } };
export const currentUser = auth.currentUser;
export const currentUserRole = 'office';
export let currentMenu = null;
export function setCurrentMenu(menu) { currentMenu = menu; }
export const MENUS = [];
