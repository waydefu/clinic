import { measure } from './support/stall-repro';

measure({ name: 'first-only', firstOnly: true, count: Number(process.env.N ?? 1500) });
