import { measure } from './support/stall-repro';

measure({ name: 'drain-d', drain: true, count: Number(process.env.N ?? 1000) });
