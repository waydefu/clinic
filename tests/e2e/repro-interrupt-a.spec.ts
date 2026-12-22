import { measure } from './support/stall-repro';

measure({ name: 'interrupt', count: Number(process.env.N ?? 1500) });
