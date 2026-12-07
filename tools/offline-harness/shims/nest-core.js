import { META } from './nest-common.js';
export class Reflector {
  getAllAndOverride(key, targets) {
    for (const t of targets) { const v = META.get(t)?.get(key); if (v !== undefined) return v; }
    return undefined;
  }
}
export const APP_GUARD = 'APP_GUARD';
export const NestFactory = {};
