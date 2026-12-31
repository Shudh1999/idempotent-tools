export const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
export const MONGODB_URL = process.env.MONGODB_URL ?? 'mongodb://127.0.0.1:27017';
export const uniq = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
